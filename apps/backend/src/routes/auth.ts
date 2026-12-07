import express, { type Request, type Response, type NextFunction, type Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { prisma } from '@propgroup/db';
import { authenticateToken, logAdminAction } from '../middleware/auth.js';
import { asyncHandler } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { sendSuccess, sendCreated } from '../utils/response.js';
import { USER_AUTH_SELECT } from '../utils/prisma-includes.js';
import { registerSchema, loginSchema, updateProfileSchema, changePasswordSchema } from '../schemas/index.js';
import crypto from 'node:crypto';
import { sendWelcomeEmail, sendPasswordResetEmail } from '../services/email.service.js';
import passport from '../config/passport.js';
import type { AuthenticatedRequest } from '../types/index.js';

import { createToken, setTokenCookie, clearTokenCookie, isTokenRevoked } from '../utils/session.js';

const router: Router = express.Router();

// Exactly what forgot-password issues: 32 random bytes, hex-encoded.
const RESET_TOKEN_RE = /^[a-f0-9]{64}$/;

// No-cache headers for all auth routes
router.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

/**
 * What is stored for a reset token: `sha256:` + its SHA-256 in hex. The prefix
 * tells a stored hash from a link issued before hashing (stored raw), and
 * RESET_TOKEN_RE means a submitted token can never contain it, so a value read
 * out of the database cannot be replayed as a token.
 */
function hashResetToken(token: string): string {
  return 'sha256:' + crypto.createHash('sha256').update(token).digest('hex');
}

// Register
router.post(
  '/register',
  asyncHandler(async (req: Request, res: Response) => {
    const validatedData = registerSchema.parse(req.body);
    validatedData.email = validatedData.email.toLowerCase().trim();

    const existingUser = await prisma.user.findUnique({
      where: { email: validatedData.email },
    });

    if (existingUser) {
      res.status(400).json({
        error: 'User already exists',
        message: 'An account with this email already exists',
      });
      return;
    }

    const hashedPassword = await bcrypt.hash(validatedData.password, 12);

    const user = await prisma.user.create({
      data: {
        email: validatedData.email,
        password: hashedPassword,
        firstName: validatedData.firstName,
        lastName: validatedData.lastName,
        phone: validatedData.phone,
        country: validatedData.country,
        investmentGoals: validatedData.investmentGoals || [],
        provider: 'local',
        isActive: true,
      },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        phone: true,
        country: true,
        role: true,
        investmentGoals: true,
        membershipTier: true,
        isActive: true,
        createdAt: true,
      },
    });

    const token = createToken(user.id);
    setTokenCookie(res, token);

    // Send welcome email (fire and forget)
    sendWelcomeEmail(user.email, user.firstName || undefined).catch(err =>
      logger.error('Failed to send welcome email', err)
    );

    sendCreated(res, user, 'User registered successfully');
  })
);

// Login
router.post('/login', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const validatedData = loginSchema.parse(req.body);
    validatedData.email = validatedData.email.toLowerCase().trim();

    passport.authenticate('local', (err: Error | null, user: Record<string, unknown> | false, info?: { message: string }) => {
      if (err) {
        res.status(500).json({ error: 'Internal Server Error', message: 'Failed to login' });
        return;
      }

      if (!user) {
        res.status(401).json({
          error: 'Invalid credentials',
          message: info?.message || 'Email or password is incorrect',
        });
        return;
      }

      const token = createToken(user.id as string);
      setTokenCookie(res, token);

      const { password: _pw, ...userWithoutPassword } = user;

      res.json({
        success: true,
        message: 'Login successful',
        data: userWithoutPassword,
      });
    })(req, res, next);
  } catch (error) {
    next(error);
  }
});

// Get current user (optional auth)
router.get(
  '/me',
  asyncHandler(async (req: Request, res: Response) => {
    const token = req.cookies?.token || req.headers.authorization?.replace('Bearer ', '');

    if (!token) {
      sendSuccess(res, null);
      return;
    }

    try {
      const secret = process.env.JWT_SECRET;
      if (!secret) throw new Error('JWT_SECRET not configured');
      const decoded = jwt.verify(token, secret) as { userId: string; iat?: number };

      const found = await prisma.user.findUnique({
        where: { id: decoded.userId },
        select: { ...USER_AUTH_SELECT, passwordChangedAt: true },
      });
      if (!found || !found.isActive || found.bannedAt || isTokenRevoked(decoded.iat, found.passwordChangedAt)) {
        sendSuccess(res, null);
        return;
      }

      const { passwordChangedAt: _changedAt, ...user } = found;
      sendSuccess(res, user);
    } catch {
      // Token invalid or expired
      sendSuccess(res, null);
    }
  })
);

// Logout — stateless JWT, just clear the cookie.
router.post('/logout', (_req: Request, res: Response) => {
  clearTokenCookie(res);

  res.json({
    success: true,
    message: 'Logged out successfully',
  });
});

// Update profile
router.put(
  '/profile',
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const validatedData = updateProfileSchema.parse(req.body);

    const updatedUser = await prisma.user.update({
      where: { id: authReq.user.id },
      data: validatedData,
      select: USER_AUTH_SELECT,
    });

    sendSuccess(res, updatedUser, 'Profile updated successfully');
  })
);

// Change password
router.put(
  '/change-password',
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const { currentPassword, newPassword } = changePasswordSchema.parse(req.body);

    const user = await prisma.user.findUnique({
      where: { id: authReq.user.id },
    });

    if (!user?.password) {
      res.status(400).json({
        error: 'Error',
        message: 'Cannot change password for OAuth accounts',
      });
      return;
    }

    const isValid = await bcrypt.compare(currentPassword, user.password);
    if (!isValid) {
      res.status(400).json({
        error: 'Invalid password',
        message: 'Current password is incorrect',
      });
      return;
    }

    const hashedNew = await bcrypt.hash(newPassword, 12);
    await prisma.user.update({
      where: { id: authReq.user.id },
      data: {
        password: hashedNew,
        // Signs out every other device; this one gets a fresh cookie below.
        passwordChangedAt: new Date(),
        // Burn any reset link still in flight. Someone who changes their
        // password because they suspect a compromise expects exactly that; a
        // live token from an hour ago quietly outranking the new password is
        // the opposite of what they just did.
        resetToken: null,
        resetTokenExpiry: null,
      },
    });

    setTokenCookie(res, createToken(authReq.user.id));
    sendSuccess(res, null, 'Password changed successfully');
  })
);

// Forgot password
router.post(
  '/forgot-password',
  asyncHandler(async (req: Request, res: Response) => {
    const { email } = req.body;
    if (!email) {
      res.status(400).json({ error: 'Email is required' });
      return;
    }

    if (typeof email !== 'string') {
      res.status(400).json({ error: 'Email is required' });
      return;
    }

    const user = await prisma.user.findUnique({ where: { email: email.toLowerCase().trim() } });

    // Always respond success to prevent email enumeration
    if (!user || !user.password) {
      sendSuccess(res, null, 'If an account exists with this email, a reset link has been sent.');
      return;
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    const resetTokenExpiry = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    // Only a hash is stored: a copy of the database must not be a set of
    // working reset links. The email carries the token itself.
    await prisma.user.update({
      where: { id: user.id },
      data: { resetToken: hashResetToken(resetToken), resetTokenExpiry },
    });

    await sendPasswordResetEmail(user.email, resetToken);

    sendSuccess(res, null, 'If an account exists with this email, a reset link has been sent.');
  })
);

// Reset password
router.post(
  '/reset-password',
  asyncHandler(async (req: Request, res: Response) => {
    const { token, password } = req.body;
    // Both must be plain strings. `token` goes straight into a Prisma `where`,
    // so a JSON object like {"not": null} would be read as a filter and match
    // any account with a live reset link — a reset without knowing the token.
    if (typeof token !== 'string' || typeof password !== 'string' || !RESET_TOKEN_RE.test(token)) {
      res.status(400).json({ error: 'Invalid or expired reset token' });
      return;
    }

    if (password.length < 8 || !/[A-Z]/.test(password) || !/[0-9]/.test(password)) {
      res.status(400).json({ error: 'Password must be at least 8 characters with 1 uppercase letter and 1 number' });
      return;
    }

    const user = await prisma.user.findFirst({
      where: {
        // The raw match accepts links sent before tokens were hashed. They
        // expire within the hour, so this branch matches nothing after that
        // and can be dropped in a later release.
        OR: [{ resetToken: hashResetToken(token) }, { resetToken: token }],
        resetTokenExpiry: { gt: new Date() },
      },
    });

    if (!user) {
      res.status(400).json({ error: 'Invalid or expired reset token' });
      return;
    }

    const hashedPassword = await bcrypt.hash(password, 12);

    await prisma.user.update({
      where: { id: user.id },
      data: {
        password: hashedPassword,
        passwordChangedAt: new Date(),
        resetToken: null,
        resetTokenExpiry: null,
      },
    });

    sendSuccess(res, null, 'Password reset successfully. You can now log in.');
  })
);

// Google OAuth Routes (only if configured)
if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
  router.get(
    '/google',
    passport.authenticate('google', { scope: ['profile', 'email'] })
  );

  router.get(
    '/google/callback',
    passport.authenticate('google', {
      failureRedirect: `${process.env.FRONTEND_URL}/login?error=oauth_failed`,
      session: false,
    }),
    (req: Request, res: Response) => {
      try {
        const user = req.user as { id: string };
        const token = createToken(user.id);
        setTokenCookie(res, token);
        res.redirect(`${process.env.FRONTEND_URL}/auth/callback?success=true`);
      } catch {
        res.redirect(`${process.env.FRONTEND_URL}/login?error=callback_failed`);
      }
    }
  );
} else {
  router.get('/google', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not configured', message: 'Google OAuth is not configured' });
  });
  router.get('/google/callback', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not configured', message: 'Google OAuth is not configured' });
  });
}

export default router;

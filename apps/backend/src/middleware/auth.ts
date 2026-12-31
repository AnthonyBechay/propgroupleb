import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { prisma } from '@propgroup/db';
import { maybeRenewSession, isTokenRevoked } from '../utils/session.js';
import type { AuthenticatedRequest, AuthUser } from '../types/index.js';
import { logger } from '../utils/logger.js';

// Middleware to prevent caching of user-specific data
export function noCache(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
}

// Main authentication middleware - verifies JWT and loads user
export async function authenticateToken(req: Request, res: Response, next: NextFunction) {
  try {
    // Add no-cache headers to authenticated requests
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const token = req.cookies?.token || req.headers.authorization?.replace('Bearer ', '');

    if (!token) {
      res.status(401).json({
        error: 'Unauthorized',
        message: 'No authentication token provided',
      });
      return;
    }

    const secret = process.env.JWT_SECRET;
    if (!secret) {
      throw new Error('JWT_SECRET is not configured');
    }

    const decoded = jwt.verify(token, secret) as { userId: string; exp?: number; iat?: number };

    const found = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: {
        id: true,
        email: true,
        role: true,
        isActive: true,
        bannedAt: true,
        emailVerifiedAt: true,
        firstName: true,
        lastName: true,
        phone: true,
        country: true,
        investmentGoals: true,
        membershipTier: true,
        membershipStartDate: true,
        membershipEndDate: true,
        agentCommissionRate: true,
        createdAt: true,
        updatedAt: true,
        passwordChangedAt: true,
      },
    });

    if (!found) {
      res.status(401).json({
        error: 'Unauthorized',
        message: 'User not found',
      });
      return;
    }

    const { passwordChangedAt, ...user } = found;

    if (!user.isActive || user.bannedAt) {
      res.status(401).json({
        error: 'Unauthorized',
        message: 'Account is inactive or banned',
      });
      return;
    }

    // Signed in before the password last changed: that login is over.
    if (isTokenRevoked(decoded.iat, passwordChangedAt)) {
      res.status(401).json({ error: 'Unauthorized', code: 'TOKEN_REVOKED', message: 'Please sign in again' });
      return;
    }

    // Keep active users signed in — slide the cookie forward past halfway.
    // Only after the checks above, or a dead login would be renewed.
    maybeRenewSession(res, decoded);

    (req as AuthenticatedRequest).user = user as AuthUser;
    next();
  } catch (error) {
    if (error instanceof Error) {
      if (error.name === 'JsonWebTokenError') {
        res.status(401).json({ error: 'Unauthorized', code: 'TOKEN_INVALID', message: 'Invalid token' });
        return;
      }
      if (error.name === 'TokenExpiredError') {
        // `code` lets the frontend distinguish "log in again" from other 401s.
        res.status(401).json({ error: 'Unauthorized', code: 'TOKEN_EXPIRED', message: 'Token expired' });
        return;
      }
    }

    logger.error('Auth middleware error', error);
    res.status(500).json({
      error: 'Internal Server Error',
      message: 'Authentication failed',
    });
  }
}

/**
 * Generic role-based authorization middleware.
 * Usage: requireRole('ADMIN', 'SUPER_ADMIN')
 */
export function requireRole(...roles: string[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = (req as AuthenticatedRequest).user;

    if (!user) {
      res.status(401).json({
        error: 'Unauthorized',
        message: 'Authentication required',
      });
      return;
    }

    if (!roles.includes(user.role)) {
      res.status(403).json({
        error: 'Forbidden',
        message: `Access requires one of: ${roles.join(', ')}`,
      });
      return;
    }

    next();
  };
}

/**
 * Optional authentication middleware.
 * Decodes the JWT if present and attaches req.user, but never rejects the
 * request. Use on public routes that behave differently for authenticated users
 * (e.g. admin sees all units; public sees only available ones).
 */
export async function optionalAuthenticateToken(req: Request, _res: Response, next: NextFunction) {
  const token = req.cookies?.token || req.headers.authorization?.replace('Bearer ', '');
  if (token) {
    try {
      const secret = process.env.JWT_SECRET;
      if (secret) {
        const decoded = jwt.verify(token, secret) as { userId: string; iat?: number };
        const found = await prisma.user.findUnique({
          where: { id: decoded.userId },
          select: {
            id: true, email: true, role: true,
            isActive: true, bannedAt: true,
            firstName: true, lastName: true,
            phone: true, country: true,
            investmentGoals: true, membershipTier: true,
            membershipStartDate: true, membershipEndDate: true,
            agentCommissionRate: true, createdAt: true, updatedAt: true,
            passwordChangedAt: true,
          },
        });
        if (found && found.isActive && !found.bannedAt && !isTokenRevoked(decoded.iat, found.passwordChangedAt)) {
          const { passwordChangedAt: _changedAt, ...user } = found;
          (req as AuthenticatedRequest).user = user as AuthUser;
        }
      }
    } catch {
      // Expired / invalid token — continue as unauthenticated
    }
  }
  next();
}

// Convenience aliases
export const requireAdmin = requireRole('ADMIN', 'SUPER_ADMIN');
export const requireSuperAdmin = requireRole('SUPER_ADMIN');
export const requireAgent = requireRole('AGENT', 'ADMIN', 'SUPER_ADMIN');

/** Anyone who works in the back office. Everybody else is the public. */
const STAFF_ROLES = ['AGENT', 'CRM_MANAGER', 'ADMIN', 'SUPER_ADMIN'];

export function isStaff(req: Request): boolean {
  const role = (req as AuthenticatedRequest).user?.role;
  return Boolean(role && STAFF_ROLES.includes(role));
}

/**
 * Fields the back office keeps on a property that must never reach a visitor:
 * who owns it and how to reach them.
 *
 * The public detail endpoints share their Prisma includes with the admin, so
 * the owner's CRM record (name, phone, WhatsApp, email) and each unit's owner
 * contact used to go out to anyone who opened a property page's JSON.
 */
const PRIVATE_FIELDS = new Set([
  'ownerLead',
  'ownerLeadId',
  // The outside broker behind a property, and what we owe him.
  'broker',
  'brokerId',
  // The developer's availability sheet, for the office only.
  'internalUrl',
  // Remarks for the office about what the page gets wrong.
  'contentCheck',
  'ownerName',
  'ownerPhone',
  'ownerUserId',
  'managedByUserId',
  'managementNote',
]);

/** Strip owner details from anything on its way to a non-staff caller. */
export function redactPrivate<T>(req: Request, payload: T): T {
  if (isStaff(req)) return payload;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const walk = (value: any): any => {
    if (Array.isArray(value)) return value.map(walk);
    // Plain objects only — a Date or a Prisma Decimal must pass through whole.
    if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (PRIVATE_FIELDS.has(k)) continue;
        out[k] = walk(v);
      }
      return out;
    }
    return value;
  };
  return walk(payload) as T;
}

/**
 * Mounted in front of every catalogue router. Applied at send time, once,
 * rather than per handler — a route that forgets is a leaked phone number.
 * A route that never authenticates has no `req.user`, so it is treated as
 * public, which is the safe direction to be wrong in.
 */
export function privateFieldGuard(req: Request, res: Response, next: NextFunction) {
  const json = res.json.bind(res);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  res.json = (body: any) => json(redactPrivate(req, body));
  next();
}

/**
 * Who may work the CRM. CRM_MANAGER runs the whole pipeline but never sees the
 * office's commission — see `canSeeMoney`.
 */
export const requireCrm = requireRole('CRM_MANAGER', 'ADMIN', 'SUPER_ADMIN');

/**
 * May this user see what the office earns?
 *
 * Enforced on the way OUT of the API, not in the UI. Hiding a number in React
 * still ships it in the JSON, and the network tab is one keystroke away.
 */
export function canSeeMoney(req: Request): boolean {
  const role = (req as AuthenticatedRequest).user?.role;
  return role === 'ADMIN' || role === 'SUPER_ADMIN';
}

/**
 * What the office earned — the one thing a CRM_MANAGER may not see.
 *
 * Deliberately just the commission. The sale price is the client's number, not
 * the agency's profit, and someone running the pipeline has to know what a
 * property went for to price the next one. Hiding it made the role unable to do
 * the job it exists for.
 */
// The rates and the broker's cut give the commission away as surely as the
// figure itself, so they travel with it.
const MONEY_FIELDS = ['commissionUsd', 'brokerCutUsd', 'sellerPct', 'buyerPct', 'brokerPct', 'sharePct', 'commissionReceivedAt'] as const;

/**
 * Strip commission from anything on its way to a CRM_MANAGER. Walks arrays and
 * nested objects so it catches money on opportunities and properties inside a
 * lead payload, not just at the top level.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function redactMoney<T>(req: Request, payload: T): T {
  if (canSeeMoney(req)) return payload;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const walk = (value: any): any => {
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if ((MONEY_FIELDS as readonly string[]).includes(k)) continue;
        out[k] = walk(v);
      }
      return out;
    }
    return value;
  };
  return walk(payload) as T;
}

/**
 * Drop money fields from an INBOUND body when the caller may not see them.
 *
 * A role that cannot read the commission must not be able to write it either.
 * Two reasons, and the second is the one that actually bit us: a writable field
 * is a read oracle (set 1, watch a total move), and the CRM's deal forms post
 * every field they render — so a CRM_MANAGER saving an otherwise unrelated edit
 * on a closed deal posted `commissionUsd: null` and silently erased the figure
 * an admin had recorded.
 */
export function stripMoneyInput<T extends Record<string, unknown>>(req: Request, body: T): T {
  if (canSeeMoney(req)) return body;
  const out = { ...body };
  for (const field of MONEY_FIELDS) delete out[field];
  return out;
}

/**
 * Log an admin action to the audit log.
 */
export async function logAdminAction(
  action: string,
  targetType: string,
  targetId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  details: Record<string, any>,
  req: Request
) {
  try {
    const user = (req as AuthenticatedRequest).user;
    // CRM_MANAGER mutates clients, properties and deals like any admin, so its
    // actions have to be auditable too. Excluding it left the one restricted
    // role as the only one whose changes left no trace.
    const privileged = ['CRM_MANAGER', 'ADMIN', 'SUPER_ADMIN'];
    if (!user || !privileged.includes(user.role)) {
      return;
    }

    await prisma.adminAuditLog.create({
      data: {
        adminId: user.id,
        action,
        targetType,
        targetId,
        details,
        ipAddress: req.ip || undefined,
        userAgent: req.get('User-Agent'),
      },
    });
  } catch (error) {
    logger.error('Error logging admin action', error);
  }
}

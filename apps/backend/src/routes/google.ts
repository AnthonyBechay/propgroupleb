import express, { type Request, type Response, type Router } from 'express';
import { authenticateToken, logAdminAction, optionalAuthenticateToken, requireAdmin } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { sendSuccess } from '../utils/response.js';
import type { AuthenticatedRequest } from '../types/index.js';
import { connectUrl, disconnectGoogle, finishConnect, googleReady, googleStatus, stateBelongsTo } from '../services/google-account.service.js';
import { syncContacts } from '../services/google-contacts.service.js';
import { syncCalendar } from '../services/google-calendar.service.js';

/** The company Google account: connect, look, sync now, disconnect. Admins only. */
const router: Router = express.Router();

const settingsPage = (result: Record<string, string>) =>
  `${(process.env.FRONTEND_URL ?? '').split(',')[0].trim().replace(/\/+$/, '')}/admin/settings/google?${new URLSearchParams(result)}`;

router.get('/status', authenticateToken, requireAdmin, asyncHandler(async (_req: Request, res: Response) => {
  sendSuccess(res, await googleStatus());
}));

router.post('/connect', authenticateToken, requireAdmin, asyncHandler(async (req: Request, res: Response) => {
  sendSuccess(res, { url: connectUrl((req as AuthenticatedRequest).user!.id) });
}));

// Google sends the browser back here. It is a page load, not a fetch, so every
// outcome ends on the settings page rather than as JSON in the window.
router.get('/callback', optionalAuthenticateToken, asyncHandler(async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user;
  const { code, state, error } = req.query as Record<string, string | undefined>;
  if (error) { res.redirect(settingsPage({ error: error === 'access_denied' ? 'You cancelled at Google. Nothing was connected.' : 'Google could not finish the connection.' })); return; }
  if (!user || !['ADMIN', 'SUPER_ADMIN'].includes(user.role) || !code || !state || !stateBelongsTo(state, user.id)) {
    res.redirect(settingsPage({ error: 'That connection expired. Press Connect again.' }));
    return;
  }
  try {
    await finishConnect(code, user.id);
    await logAdminAction('GOOGLE_CONNECT', 'google', 'company', {}, req as AuthenticatedRequest);
    // The first run can take a while with hundreds of clients; nobody waits for it.
    void syncContacts().then(() => syncCalendar()).catch((err) => logger.error('First Google sync failed', err));
    res.redirect(settingsPage({ connected: '1' }));
  } catch (err) {
    logger.error('Google account could not be connected', { error: (err as Error).message });
    res.redirect(settingsPage({ error: err instanceof AppError ? err.message : 'Google could not finish the connection.' }));
  }
}));

router.post('/sync', authenticateToken, requireAdmin, asyncHandler(async (_req: Request, res: Response) => {
  if (!(await googleReady())) throw new AppError('Connect the Google account first', 409);
  const [contacts, calendar] = await Promise.all([syncContacts(), syncCalendar()]);
  sendSuccess(res, { contacts, calendar });
}));

router.delete('/', authenticateToken, requireAdmin, asyncHandler(async (req: Request, res: Response) => {
  await disconnectGoogle();
  await logAdminAction('GOOGLE_DISCONNECT', 'google', 'company', {}, req as AuthenticatedRequest);
  sendSuccess(res, null);
}));

export default router;

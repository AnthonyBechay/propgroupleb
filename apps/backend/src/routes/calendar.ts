import express, { type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { authenticateToken, requireCrm } from '../middleware/auth.js';
import { asyncHandler } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { bookings, otherEvents } from '../services/google-calendar.service.js';
import { googleReady } from '../services/google-account.service.js';

const router: Router = express.Router();

const MAX_SPAN_MS = 45 * 24 * 60 * 60 * 1000;

// GET /api/crm/calendar?from=&to= — calls, viewings and meetings, with whatever
// else is on the company's Google Calendar. Booking is done where it always
// was: POST /api/crm/:id/call, and a deal at VIEWING_BOOKED.
router.get(
  '/',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const { from, to } = z
      .object({ from: z.coerce.date(), to: z.coerce.date() })
      .refine((q) => q.to > q.from && q.to.getTime() - q.from.getTime() <= MAX_SPAN_MS, { message: 'Ask for up to 45 days' })
      .parse(req.query);
    const [booked, google, connected] = await Promise.all([bookings(from, to), otherEvents(from, to), googleReady()]);
    sendSuccess(res, {
      connected,
      bookings: booked,
      google: google.map(({ id, title, start, end, allDay, link }) => ({ id, title, start, end, allDay, link })),
    });
  })
);

export default router;

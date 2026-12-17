import express, { type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { prisma } from '@propgroup/db';
import { authenticateToken, requireCrm, logAdminAction } from '../middleware/auth.js';
import { asyncHandler } from '../utils/errors.js';
import { sendError, sendSuccess } from '../utils/response.js';
import type { AuthenticatedRequest } from '../types/index.js';

/**
 * What the team changed on a city map ("Understand Batumi" in the back office):
 * an area's verdict, type, colour, hidden or not, its reshaped outline, and how
 * the map is drawn. One shared record per city in SystemSetting
 * `city_map_<slug>`, so the map opens the same the next day and on any device.
 *
 * The city's own description (regions, notes, landmarks) stays in
 * `apps/web/src/lib/city-maps/<city>.ts`; this only holds the changes on top.
 * The backend does not know which cities exist, so any well-formed slug is
 * accepted.
 */

const router: Router = express.Router();

const SLUG = /^[a-z0-9-]{1,40}$/;
const keyFor = (slug: string) => `city_map_${slug}`;

const latLng = z.tuple([z.number().min(-90).max(90), z.number().min(-180).max(180)]);
const regionOverride = z.object({
  hidden: z.boolean().optional(),
  colour: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  verdict: z.enum(['strong', 'selective', 'caution', 'avoid']).optional(),
  type: z.enum(['historic', 'seafront', 'highrise', 'residential', 'emerging', 'resort', 'industrial']).optional(),
  outline: z.array(latLng).min(3).max(200).optional(),
});

// The look settings are passed through as sent (the page merges them with its
// defaults); only the areas are checked field by field, since they are what
// the team relies on being right the next day.
const settingsSchema = z.object({
  regions: z.record(z.string().max(60), regionOverride).default({}),
}).passthrough();

router.get(
  '/:slug',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const { slug } = req.params;
    if (!SLUG.test(slug)) return sendError(res, 400, 'Unknown city');
    const row = await prisma.systemSetting.findUnique({ where: { key: keyFor(slug) } });
    sendSuccess(res, row ? { settings: row.value, updatedAt: row.updatedAt, updatedBy: row.updatedBy } : null);
  }),
);

router.put(
  '/:slug',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const { slug } = req.params;
    if (!SLUG.test(slug)) return sendError(res, 400, 'Unknown city');
    if (JSON.stringify(req.body ?? {}).length > 200_000) return sendError(res, 413, 'Map settings too large');
    const parsed = settingsSchema.safeParse(req.body?.settings);
    if (!parsed.success) return sendError(res, 400, 'Invalid map settings');

    const key = keyFor(slug);
    const before = await prisma.systemSetting.findUnique({ where: { key } });
    const value = parsed.data as object;
    const row = await prisma.systemSetting.upsert({
      where: { key },
      update: { value, updatedBy: authReq.user.id },
      create: { key, value, category: 'city-maps', description: `City map changes: ${slug}`, updatedBy: authReq.user.id },
    });

    // The page saves on every slider move; only a change to the areas
    // themselves is worth a line in the audit log.
    const oldRegions = JSON.stringify((before?.value as { regions?: unknown } | null)?.regions ?? {});
    const newRegions = JSON.stringify(parsed.data.regions);
    if (oldRegions !== newRegions) {
      await logAdminAction('UPDATE_CITY_MAP', 'cityMap', slug, {
        changedAreas: Object.keys(parsed.data.regions),
      }, authReq);
    }

    sendSuccess(res, { updatedAt: row.updatedAt });
  }),
);

export default router;

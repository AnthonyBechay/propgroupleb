import express, { type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { Prisma, prisma } from '@propgroup/db';
import { authenticateToken, requireAdmin, logAdminAction } from '../middleware/auth.js';
import { asyncHandler } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { TERMINAL_LIFECYCLES } from '../utils/listing-status-sync.js';
import { STOREFRONT_DEFAULT_ORDER } from '../utils/storefront-order.js';

/**
 * Admin → Storefront order. The office pins rows to the top of each public
 * site, in the order it chooses; everything unpinned keeps sorting by last
 * modified. See utils/storefront-order.ts for why each site ranks a different
 * record (Lebanon: listings, propgrp.com: properties).
 *
 *   GET /api/storefront-order?market=LEBANON|INTERNATIONAL
 *       What that site shows, in the order it shows it.
 *   PUT /api/storefront-order  { market, ids: [...] }
 *       `ids` is the complete pinned list, first to last. Anything in that
 *       market not in it loses its position.
 */
const router: Router = express.Router();

const marketSchema = z.enum(['LEBANON', 'INTERNATIONAL']);

const saveSchema = z.object({
  market: marketSchema,
  ids: z
    .array(z.string().min(1).max(64))
    .max(300)
    .refine((ids) => new Set(ids).size === ids.length, 'An item appears twice'),
});

// The same public filters as GET /api/listings, so the board lists exactly
// what propgrouplb.com shows.
const LEBANON_LISTINGS_WHERE = {
  visibility: 'PUBLIC' as const,
  status: 'ACTIVE' as const,
  AND: [
    {
      OR: [
        { building: { visibility: { not: 'HIDDEN' as const } } },
        { buildingId: null, unit: { building: { visibility: { not: 'HIDDEN' as const } } } },
      ],
    },
    { OR: [{ building: { country: 'LEBANON' } }, { unit: { building: { country: 'LEBANON' } } }] },
    { OR: [{ subjectType: 'BUILDING' as const }, { unit: { lifecycle: { notIn: TERMINAL_LIFECYCLES } } }] },
  ],
};

// The same public filters as GET /api/buildings for propgrp.com.
const INTERNATIONAL_BUILDINGS_WHERE = {
  visibility: 'PUBLIC' as const,
  country: { not: 'LEBANON' },
};

interface BoardItem {
  id: string;
  title: string;
  subtitle: string | null;
  ref: string | null;
  image: string | null;
  sortRank: number | null;
  updatedAt: Date;
}

router.get(
  '/',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const market = marketSchema.catch('LEBANON').parse(req.query.market);

    if (market === 'INTERNATIONAL') {
      const buildings = await prisma.building.findMany({
        where: INTERNATIONAL_BUILDINGS_WHERE,
        select: { id: true, title: true, ref: true, images: true, city: true, country: true, sortRank: true, updatedAt: true },
        orderBy: STOREFRONT_DEFAULT_ORDER,
        take: 500,
      });
      const items: BoardItem[] = buildings.map((b) => ({
        id: b.id,
        title: b.title,
        subtitle: [b.city, b.country].filter(Boolean).join(' · ') || null,
        ref: b.ref,
        image: b.images[0] ?? null,
        sortRank: b.sortRank,
        updatedAt: b.updatedAt,
      }));
      return sendSuccess(res, { market, items });
    }

    const buildingSelect = { title: true, ref: true, images: true, city: true } as const;
    const listings = await prisma.listing.findMany({
      where: LEBANON_LISTINGS_WHERE,
      select: {
        id: true,
        headline: true,
        intent: true,
        sortRank: true,
        updatedAt: true,
        building: { select: buildingSelect },
        unit: { select: { ref: true, unitNumber: true, images: true, building: { select: buildingSelect } } },
      },
      orderBy: STOREFRONT_DEFAULT_ORDER,
      take: 500,
    });
    const items: BoardItem[] = listings.map((l) => {
      const b = l.building ?? l.unit?.building ?? null;
      const intent = l.intent === 'FOR_RENT' ? 'For rent' : 'For sale';
      return {
        id: l.id,
        title: l.headline || b?.title || 'Untitled listing',
        subtitle: [intent, l.unit?.unitNumber ? `Unit ${l.unit.unitNumber}` : null, b?.city].filter(Boolean).join(' · '),
        ref: l.unit?.ref ?? b?.ref ?? null,
        image: l.unit?.images?.[0] ?? b?.images?.[0] ?? null,
        sortRank: l.sortRank,
        updatedAt: l.updatedAt,
      };
    });
    sendSuccess(res, { market, items });
  })
);

router.put(
  '/',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const { market, ids } = saveSchema.parse(req.body);

    // Raw SQL on purpose: a Prisma update bumps updatedAt, and a reorder is
    // not an edit. The market condition sits in both statements, so an id
    // from the other site is ignored rather than ranked.
    const ranked = Prisma.sql`unnest(${ids}::text[]) WITH ORDINALITY AS v(id, rank)`;
    let pinned: number;

    if (market === 'INTERNATIONAL') {
      const [, set] = await prisma.$transaction([
        prisma.$executeRaw`UPDATE "buildings" SET "sortRank" = NULL
          WHERE "sortRank" IS NOT NULL AND "country_name" <> 'LEBANON'`,
        prisma.$executeRaw`UPDATE "buildings" AS b SET "sortRank" = v.rank::int
          FROM ${ranked}
          WHERE b."id" = v.id AND b."country_name" <> 'LEBANON'`,
      ]);
      pinned = set;
    } else {
      const inLebanon = Prisma.sql`EXISTS (
        SELECT 1 FROM "buildings" b
         WHERE b."country_name" = 'LEBANON'
           AND (b."id" = l."buildingId"
                OR b."id" = (SELECT u."buildingId" FROM "units" u WHERE u."id" = l."unitId")))`;
      const [, set] = await prisma.$transaction([
        prisma.$executeRaw`UPDATE "listings" AS l SET "sortRank" = NULL
          WHERE l."sortRank" IS NOT NULL AND ${inLebanon}`,
        prisma.$executeRaw`UPDATE "listings" AS l SET "sortRank" = v.rank::int
          FROM ${ranked}
          WHERE l."id" = v.id AND ${inLebanon}`,
      ]);
      pinned = set;
    }

    await logAdminAction('UPDATE_STOREFRONT_ORDER', market === 'INTERNATIONAL' ? 'building' : 'listing', market, {
      market,
      ids,
      pinned,
    }, req);

    sendSuccess(res, { market, pinned }, 'Storefront order saved');
  })
);

export default router;

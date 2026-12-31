import express, { type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { prisma } from '@propgroup/db';
import { adoptPropertyMedia } from '../utils/media-layout.js';
import { authenticateToken, requireAdmin, logAdminAction, optionalAuthenticateToken, isStaff } from '../middleware/auth.js';
import { asyncHandler } from '../utils/errors.js';
import { shouldCountView, countBuildingView } from '../utils/view-counting.js';
import { logger } from '../utils/logger.js';
import { finishName, finishViewSchema, paymentPlansSchema, withTotalArea } from '../utils/unit-fields.js';
import { sendSuccess, sendCreated, sendPaginated, sendNotFound, sendError } from '../utils/response.js';
import { parsePagination, buildPaginationResponse } from '../utils/pagination.js';
import { BUILDING_LIST_INCLUDE, BUILDING_DETAIL_INCLUDE } from '../utils/prisma-includes.js';
import { deleteFile, extractKeyFromUrl } from '../services/upload.service.js';
import type { AuthenticatedRequest } from '../types/index.js';
import { nextBuildingRef, nextUnitRef, normalizeRef, looksLikeRef, buildingRefOf } from '../utils/reference.js';
import { publicCountryFilter } from '../utils/market.js';
import { STOREFRONT_DEFAULT_ORDER } from '../utils/storefront-order.js';
import { countrySchema } from '../utils/market.js';
import { syncPinFromLink } from '../utils/maps-pin.js';

/** Best-effort delete a batch of file URLs from R2. Failures are logged but do not throw. */
async function purgeFileUrls(urls: string[]): Promise<void> {
  await Promise.all(
    urls.map(async (url) => {
      try {
        const key = extractKeyFromUrl(url);
        if (key) await deleteFile(key);
      } catch (err) {
        logger.error(`Failed to purge R2 file ${url}`, err);
      }
    })
  );
}

const router: Router = express.Router();


// ── Slug helper ───────────────────────────────────────────────────────────────

async function generateUniqueSlug(
  title: string,
  excludeId?: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx?: any
): Promise<string> {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .substring(0, 60);
  const db = tx || prisma;
  let candidate = base;
  let counter = 1;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const where: Record<string, any> = { slug: candidate };
    if (excludeId) where.id = { not: excludeId };
    const exists = await db.building.findFirst({ where, select: { id: true } });
    if (!exists) return candidate;
    counter++;
    candidate = `${base}-${counter}`;
  }
}

// ── Schemas ───────────────────────────────────────────────────────────────────

/** The subset of `BuildingInvestmentData` the back office edits. */
const investmentDataSchema = z.object({
  expectedROI: z.number().optional().nullable(),
  rentalYield: z.number().optional().nullable(),
  capitalGrowth: z.number().optional().nullable(),
  annualAppreciation: z.number().optional().nullable(),
  minInvestment: z.number().optional().nullable(),
  maxInvestment: z.number().optional().nullable(),
  downPaymentPercentage: z.number().optional().nullable(),
  installmentYears: z.number().int().optional().nullable(),
  isGoldenVisaEligible: z.boolean().optional(),
  goldenVisaMinAmount: z.number().optional().nullable(),
  completionDate: z.string().optional().nullable(),
  handoverDate: z.string().optional().nullable(),
  expectedRentalStart: z.string().optional().nullable(),
  averageRentPerMonth: z.number().optional().nullable(),
  mortgageAvailable: z.boolean().optional(),
  serviceFee: z.number().optional().nullable(),
  propertyTax: z.number().optional().nullable(),
});

type InvestmentDataInput = z.infer<typeof investmentDataSchema>;

/**
 * Split the investment block out of a building body and coerce its dates.
 *
 * Kept as a helper because create and update both need it and both write the
 * row through `upsert` — a building may or may not already have one, and the
 * caller has no way to know which.
 */
function investmentWriteData(input: InvestmentDataInput) {
  const { completionDate, handoverDate, expectedRentalStart, ...rest } = input;
  return {
    ...rest,
    completionDate: completionDate ? new Date(completionDate) : null,
    handoverDate: handoverDate ? new Date(handoverDate) : null,
    expectedRentalStart: expectedRentalStart ? new Date(expectedRentalStart) : null,
  };
}

const buildingSchema = z.object({
  kind: z.enum(['STANDALONE', 'PROJECT', 'COMMUNITY', 'MIXED_USE']).optional(),
  title: z.string().min(1, 'Title is required'),
  description: z.string().optional().nullable(),
  shortDescription: z.string().optional().nullable(),
  // Which market the property belongs to — decides which website shows it.
  country: countrySchema.optional(),
  // Whose property this is, as a CRM client. Empty string clears it.
  ownerLeadId: z.string().optional().nullable(),
  // The outside broker who brought it (a Broker id). Empty string clears it.
  brokerId: z.string().optional().nullable(),
  mohafazat: z.string().optional().nullable(),
  caza: z.string().optional().nullable(),
  city: z.string().optional().nullable(),
  neighborhood: z.string().optional().nullable(),
  address: z.string().optional().nullable(),
  zipCode: z.string().optional().nullable(),
  latitude: z.number().optional().nullable(),
  longitude: z.number().optional().nullable(),
  locationUrl: z.string().optional().nullable(),
  distanceToSea: z.number().int().min(0).max(1_000_000).optional().nullable(),
  builtYear: z.number().int().optional().nullable(),
  totalFloors: z.number().int().optional().nullable(),
  parkingSpaces: z.number().int().optional().nullable(),
  hasConcierge: z.boolean().optional(),
  hasGenerator: z.boolean().optional(),
  hasSolarPower: z.boolean().optional(),
  hasElevator: z.boolean().optional(),
  hasPool: z.boolean().optional(),
  hasGym: z.boolean().optional(),
  hasGarden: z.boolean().optional(),
  hasSecurity: z.boolean().optional(),
  hasRooftop: z.boolean().optional(),
  // International stock (imported from the Georgia system) uses these.
  hasCentralAC: z.boolean().optional(),
  availableFrom: z.string().optional().nullable(),
  reservedUntil: z.string().optional().nullable(),
  soldAt: z.string().optional().nullable(),
  status: z.enum(['OFF_PLAN', 'NEW_BUILD', 'RESALE']).optional(),
  source: z.enum(['ADMIN', 'OWNER']).optional(),
  visibility: z.enum(['PUBLIC', 'ELITE_ONLY', 'HIDDEN']).optional(),
  featured: z.boolean().optional(),
  featuredUntil: z.string().optional().nullable(),
  images: z.array(z.string()).optional(),
  videoUrl: z.string().optional().nullable(),
  youtubeUrls: z.array(z.string().url()).optional(),
  virtualTourUrl: z.string().optional().nullable(),
  slug: z.string().optional().nullable(),
  metaTitle: z.string().optional().nullable(),
  metaDescription: z.string().optional().nullable(),
  highlightedFeatures: z.array(z.string()).optional(),
  developerId: z.string().optional().nullable(),
  locationGuideId: z.string().optional().nullable(),
  agentId: z.string().optional().nullable(),
  // Investment figures. `BuildingInvestmentData` has always been rendered by
  // the public site — the ROI badge on every card, Expected ROI and Rental
  // Yield on the listing page, the golden-visa flag, and the sort keys the AI
  // search uses — but only the legacy `/api/properties` route could write it,
  // and the back office stopped calling that route. So in practice no property
  // managed from here could ever have any of it.
  investmentData: investmentDataSchema.optional().nullable(),
  paymentPlans: paymentPlansSchema.optional().nullable(),
  // One parking space in this project, in USD, bought on top of the apartment.
  parkingPrice: z.number().min(0).optional().nullable(),
  // It becomes a link the office clicks, so only a web address will do.
  internalUrl: z.string().trim().max(2000)
    .regex(/^https?:\/\//i, 'The internal link must start with http:// or https://')
    .optional().nullable(),
});

const unitCreateSchema = z.object({
  kind: z.enum(['APARTMENT', 'STUDIO', 'DUPLEX', 'PENTHOUSE', 'VILLA', 'TOWNHOUSE', 'SHOP', 'OFFICE', 'SHOWROOM', 'WAREHOUSE', 'RESTAURANT', 'CLINIC', 'WHOLE_BUILDING', 'LAND_PARCEL', 'STORAGE', 'PARKING']).optional(),
  name: z.string().optional().nullable(),
  unitNumber: z.string().optional().nullable(),
  bedrooms: z.number().int().optional().nullable(),
  bathrooms: z.number().int().optional().nullable(),
  areaSqm: z.number().optional().nullable(),
  // With a living area, areaSqm is worked out from the two (withTotalArea).
  livingAreaSqm: z.number().min(0).optional().nullable(),
  balconyAreaSqm: z.number().min(0).optional().nullable(),

  // A repeatable type ("1 bedroom" in a development) rather than one specific
  // apartment. Types never sell out — we broker them, we don't own the stock.
  isUnitType: z.boolean().optional(),
  floor: z.number().int().optional().nullable(),
  parkingSpaces: z.number().int().optional().nullable(),
  lifecycle: z.enum(['DRAFT', 'FOR_SALE', 'RESERVED', 'SOLD', 'OWNER_OCCUPIED', 'FOR_RENT', 'RENTED', 'VACANT', 'OFF_MARKET']).optional(),
  ownershipSource: z.enum(['PLATFORM_SOLD', 'EXTERNAL']).optional(),
  ownerName: z.string().optional().nullable(),
  ownerPhone: z.string().optional().nullable(),
  ownerUserId: z.string().optional().nullable(),
  askingPrice: z.number().optional().nullable(),
  askingCurrency: z.enum(['USD', 'LBP']).optional().nullable(),
  // Accepted by `PUT /api/units/:id` but absent here, so a unit's sale could
  // only be recorded on a second save. The client portal builds a purchase
  // price and date out of these.
  soldPrice: z.number().optional().nullable(),
  soldCurrency: z.enum(['USD', 'LBP']).optional().nullable(),
  soldAt: z.string().optional().nullable(),
  rentAmount: z.number().optional().nullable(),
  rentCurrency: z.enum(['USD', 'LBP']).optional().nullable(),
  rentPeriod: z.enum(['MONTHLY', 'QUARTERLY', 'YEARLY']).optional().nullable(),
  generatorAmpere: z.number().int().optional().nullable(),
  // Accepted by `PUT /api/units/:id` but not here, so a unit could only be
  // given a furnishing or ownership type on a second save.
  furnishing: z.enum(['UNFURNISHED', 'SEMI_FURNISHED', 'FULLY_FURNISHED']).optional().nullable(),
  ownership: z.enum(['FREEHOLD', 'LEASEHOLD']).optional().nullable(),
  images: z.array(z.string()).optional(),
  notes: z.string().optional().nullable(),
  features: z.array(z.string()).optional(),
  views: z.array(z.string()).optional(),
});

// ── GET / — public list ───────────────────────────────────────────────────────

router.get(
  '/',
  optionalAuthenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const { page, limit, skip } = parsePagination(req.query as Record<string, string>);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const where: Record<string, any> = {};

    const { kind, mohafazat, caza, city, status, featured, search, visibility } = req.query as Record<string, string>;

    // PUBLIC only, unless staff ask otherwise. This used to honour the query
    // param for anyone, so `?visibility=all` listed hidden properties.
    if (!isStaff(req)) {
      where.visibility = 'PUBLIC';
    } else if (visibility && visibility !== 'all') {
      where.visibility = visibility;
    } else if (!visibility) {
      where.visibility = 'PUBLIC';
    }

    // One database, two websites: a property belongs to whichever market its
    // country says. Admin passes country=all to see the whole book.
    const country = publicCountryFilter(req);
    if (country) where.country = country;

    if (kind) where.kind = kind;
    if (mohafazat) where.mohafazat = { contains: mohafazat, mode: 'insensitive' };
    if (caza) where.caza = { contains: caza, mode: 'insensitive' };
    if (city) where.city = { contains: city, mode: 'insensitive' };
    if (status) where.status = status;
    if (featured === 'true') where.featured = true;

    if (search) {
      // A client quoting "PG-1042" should land on exactly that property, so a
      // reference-shaped query becomes an exact lookup rather than a text match.
      if (looksLikeRef(search)) {
        // A unit code (PG-1042-2) still finds its property.
        where.ref = buildingRefOf(normalizeRef(search));
      } else {
        where.OR = [
          { ref: { contains: search, mode: 'insensitive' } },
          { title: { contains: search, mode: 'insensitive' } },
          { description: { contains: search, mode: 'insensitive' } },
          { city: { contains: search, mode: 'insensitive' } },
          { neighborhood: { contains: search, mode: 'insensitive' } },
        ];
      }
    }

    const [buildings, total] = await Promise.all([
      prisma.building.findMany({
        where,
        include: BUILDING_LIST_INCLUDE,
        // The storefronts (Georgia reads this list) show the office's manual
        // order first (Admin → Storefront order, utils/storefront-order.ts),
        // then last modified, then newest. Any edit to the property, a unit or
        // a listing bumps updatedAt (middleware/touch-listings.ts); a view does
        // not. The back office keeps newest-created first.
        orderBy: isStaff(req) ? { createdAt: 'desc' } : STOREFRONT_DEFAULT_ORDER,
        skip,
        take: limit,
      }),
      prisma.building.count({ where }),
    ]);

    sendPaginated(res, buildings, buildPaginationResponse(page, limit, total));
  })
);

// ── GET /slug/:slug — public by slug ──────────────────────────────────────────

router.get(
  '/slug/:slug',
  optionalAuthenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    // One lookup for whatever a storefront link carries: the slug, the id, or
    // a slug the property had before an admin renamed it. The response carries
    // the current slug, so the page can redirect to it.
    const key = req.params.slug;
    const building = await prisma.building.findFirst({
      where: { OR: [{ slug: key }, { id: key }, { previousSlugs: { has: key } }] },
      include: BUILDING_DETAIL_INCLUDE,
    });

    // A hidden property does not exist as far as a visitor is concerned.
    if (!building || (building.visibility === 'HIDDEN' && !isStaff(req))) {
      sendNotFound(res, 'Building');
      return;
    }

    if (shouldCountView(req)) {

      countBuildingView(building.id);

    }

    sendSuccess(res, building);
  })
);

// ── GET /:id — public detail ──────────────────────────────────────────────────

router.get(
  '/:id',
  optionalAuthenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const building =
      (await prisma.building.findUnique({ where: { id: req.params.id }, include: BUILDING_DETAIL_INCLUDE })) ??
      // An id from before the Georgia import (see Building.previousSlugs). The
      // response carries the current id and slug, so the page can redirect.
      (await prisma.building.findFirst({ where: { previousSlugs: { has: req.params.id } }, include: BUILDING_DETAIL_INCLUDE }));

    if (!building || (building.visibility === 'HIDDEN' && !isStaff(req))) {
      sendNotFound(res, 'Building');
      return;
    }

    if (shouldCountView(req)) {

      countBuildingView(building.id);

    }

    sendSuccess(res, building);
  })
);

// ── GET /:id/units — list units for a building ────────────────────────────────

router.get(
  '/:id/units',
  optionalAuthenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const isAdmin =
      authReq.user && ['ADMIN', 'SUPER_ADMIN'].includes(authReq.user.role);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const where: Record<string, any> = { buildingId: req.params.id };
    if (!isAdmin) {
      where.lifecycle = { in: ['FOR_SALE', 'FOR_RENT', 'RESERVED', 'SOLD'] };
    }

    const units = await prisma.unit.findMany({
      where,
      include: {
        options: true,
        // Include active listings so the admin UI can show listing status per unit
        listings: {
          where: { status: { notIn: ['ARCHIVED', 'CLOSED'] } },
          select: { id: true, intent: true, status: true, price: true, currency: true, slug: true },
        },
      },
      orderBy: [{ floor: 'asc' }, { unitNumber: 'asc' }],
    });

    sendSuccess(res, units);
  })
);

// ── POST / — create building (admin or PM-company member) ─────────────────────

router.post(
  '/',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const data = buildingSchema.parse(req.body);

    const { investmentData, ...buildingFields } = data;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await prisma.$transaction(async (tx: any) => {
      const slug = data.slug || (await generateUniqueSlug(data.title, undefined, tx));
      const createData = {
        ...buildingFields,
        // An empty select is "no owner", not a foreign key of "".
        ownerLeadId: data.ownerLeadId || null,
        brokerId: data.brokerId || null,
        ref: await nextBuildingRef(tx),
        slug,
        images: data.images ?? [],
        youtubeUrls: data.youtubeUrls ?? [],
        highlightedFeatures: data.highlightedFeatures ?? [],
        featuredUntil: data.featuredUntil ? new Date(data.featuredUntil) : undefined,
        availableFrom: data.availableFrom ? new Date(data.availableFrom) : undefined,
        reservedUntil: data.reservedUntil ? new Date(data.reservedUntil) : undefined,
        soldAt: data.soldAt ? new Date(data.soldAt) : undefined,
        publishedAt: new Date(),
      };
      const created = await tx.building.create({ data: createData });
      if (investmentData) {
        await tx.buildingInvestmentData.create({
          data: { ...investmentWriteData(investmentData), buildingId: created.id },
        });
      }
      return created;
    });

    void syncPinFromLink(result.id);
    // Photos uploaded before the property existed were staged; now it has a
    // reference code, move them into its folder (after the response).
    res.on('finish', () => void adoptPropertyMedia(result.id));
    await logAdminAction('CREATE_BUILDING', 'building', result.id, { title: result.title }, authReq);
    sendCreated(res, result, 'Building created successfully');
  })
);

// ── POST /:id/units — create unit under building (admin) ──────────────────────

router.post(
  '/:id/units',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;

    const building = await prisma.building.findUnique({
      where: { id: req.params.id },
      select: { id: true },
    });
    if (!building) { sendNotFound(res, 'Building'); return; }

    const data = withTotalArea(unitCreateSchema.parse(req.body));
    const unit = await prisma.unit.create({
      data: {
        ...data,
        buildingId: req.params.id,
        ref: await nextUnitRef(req.params.id),
        images: data.images ?? [],
        features: data.features ?? [],
        views: data.views ?? [],
        askingPrice: data.askingPrice !== undefined && data.askingPrice !== null ? data.askingPrice : undefined,
        rentAmount: data.rentAmount !== undefined && data.rentAmount !== null ? data.rentAmount : undefined,
        // A `DateTime` column, and the schema takes it as an ISO string —
        // handing Prisma the string throws.
        soldAt: data.soldAt ? new Date(data.soldAt) : undefined,
      },
      include: { options: true },
    });

    // The admin never has to declare "is this a project?" — a building becomes
    // one the moment it holds more than one unit.
    const unitCount = await prisma.unit.count({ where: { buildingId: req.params.id } });
    if (unitCount > 1) {
      await prisma.building.updateMany({
        where: { id: req.params.id, kind: 'STANDALONE' },
        data: { kind: 'PROJECT' },
      });
    }

    await logAdminAction('CREATE_UNIT', 'unit', unit.id, { buildingId: req.params.id }, authReq);
    sendCreated(res, unit, 'Unit created successfully');
  })
);

// ── Unit options — the finish / payment choices a buyer picks between ────────
// White-frame vs turnkey, each with its own price per m² and payment plan.
// Imported Georgian projects rely on these, and until now they could only be
// managed through the legacy /api/properties route.

const optionSchema = z.object({
  name: z.string().min(1).max(120).transform(finishName),
  // Required in the schema — an option without a price per m² can't be quoted.
  pricePerSqm: z.number().min(0),
  currency: z.enum(['USD', 'LBP']).default('USD'),
  initialPayment: z.number().min(0).max(100).optional().nullable(),
  description: z.string().max(2000).optional().nullable(),
  // No default: an update that leaves it out must not wipe it.
  views: z.array(finishViewSchema).max(1).optional(),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  paymentPlanDetails: z.any().optional().nullable(),
});

router.post(
  '/:id/units/:unitId/options',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const unit = await prisma.unit.findFirst({
      where: { id: req.params.unitId, buildingId: req.params.id },
      select: { id: true },
    });
    if (!unit) { sendNotFound(res, 'Unit'); return; }

    const data = optionSchema.parse(req.body);
    const option = await prisma.unitOption.create({ data: { ...data, unitId: unit.id } });
    await logAdminAction('CREATE_UNIT_OPTION', 'unit', unit.id, { name: option.name }, authReq);
    sendCreated(res, option, 'Option added');
  })
);

router.put(
  '/:id/units/:unitId/options/:optionId',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const existing = await prisma.unitOption.findFirst({
      where: { id: req.params.optionId, unitId: req.params.unitId },
      select: { id: true },
    });
    if (!existing) { sendNotFound(res, 'Option'); return; }

    const data = optionSchema.partial().parse(req.body);
    const option = await prisma.unitOption.update({ where: { id: existing.id }, data });
    await logAdminAction('UPDATE_UNIT_OPTION', 'unit', req.params.unitId, { name: option.name }, authReq);
    sendSuccess(res, option, 'Option updated');
  })
);

router.delete(
  '/:id/units/:unitId/options/:optionId',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const existing = await prisma.unitOption.findFirst({
      where: { id: req.params.optionId, unitId: req.params.unitId },
      select: { id: true },
    });
    if (!existing) { sendNotFound(res, 'Option'); return; }
    await prisma.unitOption.delete({ where: { id: existing.id } });
    await logAdminAction('DELETE_UNIT_OPTION', 'unit', req.params.unitId, {}, authReq);
    sendSuccess(res, { id: existing.id }, 'Option removed');
  })
);

// ── PUT /:id — update building (admin) ────────────────────────────────────────

router.put(
  '/:id',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const data = buildingSchema.partial().parse(req.body);

    const existing = await prisma.building.findUnique({
      where: { id: req.params.id },
      select: { id: true, title: true, slug: true, previousSlugs: true },
    });
    if (!existing) { sendNotFound(res, 'Building'); return; }

    const { investmentData, ...buildingFields } = data;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const updateData: Record<string, any> = { ...buildingFields };
    // These four arrive as ISO strings and are `DateTime` columns. Only
    // `featuredUntil` was ever converted, so a body carrying any of the other
    // three reached Prisma as a string and threw — which is why nothing in the
    // admin had ever sent them.
    if (data.featuredUntil) updateData.featuredUntil = new Date(data.featuredUntil);
    if ('availableFrom' in data) updateData.availableFrom = data.availableFrom ? new Date(data.availableFrom) : null;
    if ('reservedUntil' in data) updateData.reservedUntil = data.reservedUntil ? new Date(data.reservedUntil) : null;
    if ('soldAt' in data) updateData.soldAt = data.soldAt ? new Date(data.soldAt) : null;
    // Only touch the owner when the caller actually sent the field, so a
    // partial update from another screen can't silently unlink it.
    if ('ownerLeadId' in data) updateData.ownerLeadId = data.ownerLeadId || null;
    if ('brokerId' in data) updateData.brokerId = data.brokerId || null;

    // Regenerate slug if title changed
    if (data.title && data.title !== existing.title && !data.slug) {
      updateData.slug = await generateUniqueSlug(data.title, req.params.id);
    }
    // Keep the old address working: links to it are already out there.
    if (updateData.slug && existing.slug && updateData.slug !== existing.slug) {
      updateData.previousSlugs = [...new Set([existing.slug, ...existing.previousSlugs])]
        .filter((s) => s !== updateData.slug)
        .slice(0, 20);
    }

    const result = await prisma.building.update({
      where: { id: req.params.id },
      data: updateData,
    });
    // The pin follows the Google Maps link, whenever the property is saved.
    void syncPinFromLink(req.params.id);

    // Upsert rather than update: most buildings have no investment row yet, and
    // the form has no way to tell the difference.
    if (investmentData) {
      const write = investmentWriteData(investmentData);
      await prisma.buildingInvestmentData.upsert({
        where: { buildingId: req.params.id },
        create: { ...write, buildingId: req.params.id },
        update: write,
      });
    }

    await logAdminAction('UPDATE_BUILDING', 'building', req.params.id, { title: result.title }, authReq);
    sendSuccess(res, result, 'Building updated successfully');
  })
);

// ── POST /:id/archive — hide the property + archive its listings (admin) ──────
// Non-destructive alternative to delete: the building and its data stay, but it
// disappears from the public site and its listings become ARCHIVED.
router.post(
  '/:id/archive',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const existing = await prisma.building.findUnique({
      where: { id: req.params.id },
      select: { id: true, title: true },
    });
    if (!existing) { sendNotFound(res, 'Building'); return; }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await prisma.$transaction(async (tx: any) => {
      const building = await tx.building.update({
        where: { id: req.params.id },
        data: { visibility: 'HIDDEN' },
      });
      const { count } = await tx.listing.updateMany({
        where: { buildingId: req.params.id, status: { notIn: ['ARCHIVED', 'CLOSED'] } },
        data: { status: 'ARCHIVED' },
      });
      return { building, archivedListings: count };
    });

    await logAdminAction('ARCHIVE_BUILDING', 'building', req.params.id, {
      title: existing.title, archivedListings: result.archivedListings,
    }, authReq);
    sendSuccess(res, result, 'Property archived');
  })
);

// ── POST /:id/sold — mark property sold: units SOLD, listings CLOSED (admin) ──
router.post(
  '/:id/sold',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const existing = await prisma.building.findUnique({
      where: { id: req.params.id },
      select: {
        id: true, title: true, country: true,
        units: { select: { id: true, isUnitType: true } },
      },
    });
    if (!existing) { sendNotFound(res, 'Building'); return; }

    // A development we broker is never "sold" — its unit types are templates
    // many clients buy, and closing them would take the project away from every
    // other client mid-conversation.
    if (existing.units.some((u) => u.isUnitType)) {
      sendError(
        res,
        400,
        'This property has repeatable unit types, so it can’t be marked sold. Close the individual deals in the CRM instead.'
      );
      return;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await prisma.$transaction(async (tx: any) => {
      // Every unit becomes SOLD…
      await tx.unit.updateMany({
        where: { buildingId: req.params.id },
        data: { lifecycle: 'SOLD' },
      });
      // …and every still-open listing on this building closes.
      const { count } = await tx.listing.updateMany({
        where: { buildingId: req.params.id, status: { in: ['ACTIVE', 'UNDER_OFFER', 'DRAFT'] } },
        data: { status: 'CLOSED', closedAt: new Date(), closingReason: 'Property marked sold' },
      });
      // Lebanon's site shows listings, so closing them is enough. propgrp.com
      // shows the property itself, so a sold ready apartment abroad has to be
      // hidden too, or it stays on the site with no price.
      if (existing.country !== 'LEBANON') {
        await tx.building.update({
          where: { id: req.params.id },
          data: { soldAt: new Date(), visibility: 'HIDDEN' },
        });
      }
      return { soldUnits: existing.units.length, closedListings: count };
    });

    await logAdminAction('MARK_BUILDING_SOLD', 'building', req.params.id, {
      title: existing.title, closedListings: result.closedListings,
    }, authReq);
    sendSuccess(res, result, 'Property marked as sold');
  })
);

// ── DELETE /:id — delete building (admin) ─────────────────────────────────────

router.delete(
  '/:id',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;

    // Pull image arrays so we can clean up R2 after the DB delete cascades.
    const existing = await prisma.building.findUnique({
      where: { id: req.params.id },
      select: {
        id: true,
        title: true,
        images: true,
        units: { select: { images: true } },
        documents: { select: { fileUrl: true } },
      },
    });
    if (!existing) { sendNotFound(res, 'Building'); return; }

    await prisma.building.delete({ where: { id: req.params.id } });

    // Best-effort R2 cleanup — never block the response on it.
    const fileUrls = [
      ...(existing.images ?? []),
      ...existing.units.flatMap((u: { images: string[] }) => u.images ?? []),
      ...existing.documents.map((d: { fileUrl: string }) => d.fileUrl),
    ];
    if (fileUrls.length > 0) {
      // Fire-and-forget — the API responds immediately.
      purgeFileUrls(fileUrls).catch((err) =>
        logger.error(`R2 purge after building ${req.params.id} delete failed`, err)
      );
    }

    await logAdminAction('DELETE_BUILDING', 'building', req.params.id, { title: existing.title }, authReq);
    sendSuccess(res, null, 'Building deleted successfully');
  })
);

export default router;

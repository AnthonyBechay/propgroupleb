import express, { type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { prisma } from '@propgroup/db';
import { authenticateToken, requireAdmin, logAdminAction, optionalAuthenticateToken } from '../middleware/auth.js';
import { asyncHandler } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { withTotalArea } from '../utils/unit-fields.js';
import { sendSuccess, sendCreated, sendPaginated, sendNotFound, sendError } from '../utils/response.js';
import { parsePagination, buildPaginationResponse } from '../utils/pagination.js';
import { UNIT_LIST_INCLUDE, UNIT_DETAIL_INCLUDE } from '../utils/prisma-includes.js';
import { deleteFile, extractKeyFromUrl } from '../services/upload.service.js';
import { syncListingsFromUnitLifecycle, type UnitLifecycle } from '../utils/listing-status-sync.js';
import type { AuthenticatedRequest } from '../types/index.js';

const router: Router = express.Router();


// ── Schemas ───────────────────────────────────────────────────────────────────

const unitUpdateSchema = z.object({
  kind: z.enum(['APARTMENT', 'STUDIO', 'DUPLEX', 'PENTHOUSE', 'VILLA', 'TOWNHOUSE', 'SHOP', 'OFFICE', 'SHOWROOM', 'WAREHOUSE', 'RESTAURANT', 'CLINIC', 'WHOLE_BUILDING', 'LAND_PARCEL', 'STORAGE', 'PARKING']).optional(),
  name: z.string().optional().nullable(),
  unitNumber: z.string().optional().nullable(),
  bedrooms: z.number().int().optional().nullable(),
  bathrooms: z.number().int().optional().nullable(),
  areaSqm: z.number().optional().nullable(),
  // With a living area, areaSqm is worked out from the two (withTotalArea).
  livingAreaSqm: z.number().min(0).optional().nullable(),
  balconyAreaSqm: z.number().min(0).optional().nullable(),
  floor: z.number().int().optional().nullable(),
  parkingSpaces: z.number().int().optional().nullable(),
  // A repeatable type ("1 bedroom" in a development) rather than one specific
  // apartment. This was missing, and Zod strips unknown keys rather than
  // rejecting them — so the admin's "this is a unit type" checkbox posted the
  // value on every save and the server silently dropped it. It could be set
  // when the unit was created and never changed afterwards.
  isUnitType: z.boolean().optional(),
  furnishing: z.enum(['UNFURNISHED', 'SEMI_FURNISHED', 'FULLY_FURNISHED']).optional().nullable(),
  ownership: z.enum(['FREEHOLD', 'LEASEHOLD']).optional().nullable(),
  views: z.array(z.string()).optional(),
  features: z.array(z.string()).optional(),
  lifecycle: z.enum(['DRAFT', 'FOR_SALE', 'RESERVED', 'SOLD', 'OWNER_OCCUPIED', 'FOR_RENT', 'RENTED', 'VACANT', 'OFF_MARKET']).optional(),
  ownershipSource: z.enum(['PLATFORM_SOLD', 'EXTERNAL']).optional(),
  ownerName: z.string().optional().nullable(),
  ownerPhone: z.string().optional().nullable(),
  ownerUserId: z.string().optional().nullable(),
  managedByUserId: z.string().optional().nullable(),
  managementNote: z.string().optional().nullable(),
  managementStartedAt: z.string().optional().nullable(),
  askingPrice: z.number().optional().nullable(),
  askingCurrency: z.enum(['USD', 'LBP']).optional().nullable(),
  soldPrice: z.number().optional().nullable(),
  soldCurrency: z.enum(['USD', 'LBP']).optional().nullable(),
  soldAt: z.string().optional().nullable(),
  rentAmount: z.number().optional().nullable(),
  rentCurrency: z.enum(['USD', 'LBP']).optional().nullable(),
  rentPeriod: z.enum(['MONTHLY', 'QUARTERLY', 'YEARLY']).optional().nullable(),
  generatorAmpere: z.number().int().optional().nullable(),
  images: z.array(z.string()).optional(),
  notes: z.string().optional().nullable(),
});

const optionSchema = z.object({
  name: z.string().min(1, 'Option name is required'),
  pricePerSqm: z.number().min(0),
  currency: z.enum(['USD', 'LBP']).optional(),
  initialPayment: z.number().optional().nullable(),
  paymentPlanDetails: z.any().optional().nullable(),
  description: z.string().optional().nullable(),
});

// ── GET / — admin list all units ──────────────────────────────────────────────

router.get(
  '/',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const { page, limit, skip } = parsePagination(req.query as Record<string, string>);
    const { buildingId, kind, lifecycle, ownershipSource } = req.query as Record<string, string>;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const where: Record<string, any> = {};
    if (buildingId) where.buildingId = buildingId;
    if (kind) where.kind = kind;
    if (lifecycle) where.lifecycle = lifecycle;
    if (ownershipSource) where.ownershipSource = ownershipSource;

    const [units, total] = await Promise.all([
      prisma.unit.findMany({
        where,
        include: UNIT_LIST_INCLUDE,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      prisma.unit.count({ where }),
    ]);

    sendPaginated(res, units, buildPaginationResponse(page, limit, total));
  })
);

// ── GET /mine — units the signed-in user owns ─────────────────────────────────
// Registered ABOVE `/:id`. Express matches in registration order, so while this
// sat at the bottom of the file every request for it was answered by the
// single-unit handler looking up a unit whose id is the literal string "mine".
router.get(
  '/mine',
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const units = await prisma.unit.findMany({
      where: { ownerUserId: authReq.user.id },
      include: {
        building: { select: { id: true, title: true, city: true, caza: true, mohafazat: true, images: true, slug: true } },
        listings: { where: { status: { notIn: ['ARCHIVED'] } }, select: { id: true, slug: true, intent: true, status: true, price: true, currency: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });
    sendSuccess(res, units);
  })
);

// ── GET /:id — detail (public if FOR_SALE|FOR_RENT, else admin) ───────────────
router.get(
  '/:id',
  optionalAuthenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const unit = await prisma.unit.findUnique({
      where: { id: req.params.id },
      include: UNIT_DETAIL_INCLUDE,
    });

    if (!unit) { sendNotFound(res, 'Unit'); return; }

    const isPublicLifecycle = ['FOR_SALE', 'FOR_RENT', 'RESERVED', 'SOLD'].includes(unit.lifecycle);
    const isAdmin =
      authReq.user && ['ADMIN', 'SUPER_ADMIN'].includes(authReq.user.role);

    if (!isPublicLifecycle && !isAdmin) {
      sendError(res, 403, 'Access denied');
      return;
    }

    sendSuccess(res, unit);
  })
);

// ── GET /:id/options — get unit options ────────────────────────────────────────

router.get(
  '/:id/options',
  asyncHandler(async (req: Request, res: Response) => {
    const options = await prisma.unitOption.findMany({
      where: { unitId: req.params.id },
      orderBy: { createdAt: 'asc' },
    });
    sendSuccess(res, options);
  })
);

// ── POST /:id/options — create option ─────────────────────────────────────────

router.post(
  '/:id/options',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const data = optionSchema.parse(req.body);

    const unit = await prisma.unit.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!unit) { sendNotFound(res, 'Unit'); return; }

    const option = await prisma.unitOption.create({
      data: { ...data, unitId: req.params.id },
    });

    await logAdminAction('CREATE_UNIT_OPTION', 'unitOption', option.id, { unitId: req.params.id, name: option.name }, authReq);
    sendCreated(res, option, 'Unit option created successfully');
  })
);

// ── PUT /:id/options/:optionId — update option ────────────────────────────────

router.put(
  '/:id/options/:optionId',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const data = optionSchema.partial().parse(req.body);

    const existing = await prisma.unitOption.findUnique({
      where: { id: req.params.optionId },
      select: { id: true },
    });
    if (!existing) { sendNotFound(res, 'Unit option'); return; }

    const option = await prisma.unitOption.update({
      where: { id: req.params.optionId },
      data,
    });

    await logAdminAction('UPDATE_UNIT_OPTION', 'unitOption', option.id, { unitId: req.params.id }, authReq);
    sendSuccess(res, option, 'Unit option updated successfully');
  })
);

// ── DELETE /:id/options/:optionId — delete option ─────────────────────────────

router.delete(
  '/:id/options/:optionId',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;

    const existing = await prisma.unitOption.findUnique({
      where: { id: req.params.optionId },
      select: { id: true },
    });
    if (!existing) { sendNotFound(res, 'Unit option'); return; }

    await prisma.unitOption.delete({ where: { id: req.params.optionId } });
    await logAdminAction('DELETE_UNIT_OPTION', 'unitOption', req.params.optionId, { unitId: req.params.id }, authReq);
    sendSuccess(res, null, 'Unit option deleted successfully');
  })
);

// ── PUT /:id — update unit (admin/property_manager) ───────────────────────────

router.put(
  '/:id',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const data = withTotalArea(unitUpdateSchema.parse(req.body));

    const existing = await prisma.unit.findUnique({
      where: { id: req.params.id },
      select: { id: true, lifecycle: true },
    });
    if (!existing) { sendNotFound(res, 'Unit'); return; }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const updateData: Record<string, any> = { ...data };
    if (data.managementStartedAt) updateData.managementStartedAt = new Date(data.managementStartedAt);
    if (data.soldAt) updateData.soldAt = new Date(data.soldAt);

    // If the lifecycle is changing, propagate it to this unit's listings in the
    // same transaction (e.g. SOLD closes the active listing so the apartment
    // stops showing as available). See utils/listing-status-sync.ts.
    const lifecycleChanged = data.lifecycle != null && data.lifecycle !== existing.lifecycle;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { unit, listingsAffected } = await prisma.$transaction(async (tx: any) => {
      const updated = await tx.unit.update({
        where: { id: req.params.id },
        data: updateData,
        include: { options: true },
      });
      let affected = 0;
      if (lifecycleChanged) {
        affected = await syncListingsFromUnitLifecycle(tx, updated.id, data.lifecycle as UnitLifecycle);
      }
      return { unit: updated, listingsAffected: affected };
    });

    await logAdminAction('UPDATE_UNIT', 'unit', unit.id, { lifecycle: unit.lifecycle, listingsAffected }, authReq);
    sendSuccess(
      res,
      unit,
      listingsAffected > 0
        ? `Unit updated — ${listingsAffected} listing${listingsAffected === 1 ? '' : 's'} updated to match`
        : 'Unit updated successfully',
    );
  })
);

// ── DELETE /:id — delete unit (admin) ─────────────────────────────────────────

router.delete(
  '/:id',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;

    const existing = await prisma.unit.findUnique({
      where: { id: req.params.id },
      select: { id: true, buildingId: true, images: true },
    });
    if (!existing) { sendNotFound(res, 'Unit'); return; }

    await prisma.unit.delete({ where: { id: req.params.id } });

    // Best-effort R2 cleanup for the unit's images — fire-and-forget.
    if (existing.images && existing.images.length > 0) {
      Promise.all(
        existing.images.map(async (url: string) => {
          try {
            const key = extractKeyFromUrl(url);
            if (key) await deleteFile(key);
          } catch (err) {
            logger.error(`Failed to purge R2 file ${url}`, err);
          }
        })
      ).catch((err) => logger.error(`R2 purge after unit ${req.params.id} delete failed`, err));
    }

    await logAdminAction('DELETE_UNIT', 'unit', req.params.id, { buildingId: existing.buildingId }, authReq);
    sendSuccess(res, null, 'Unit deleted successfully');
  })
);

// ── PUT /:id/assign-owner — admin assigns (or clears) a unit's owner by email ──
// Works for any registered user (Google or email signup). Pass { email: null }
// or omit to unassign.
router.put(
  '/:id/assign-owner',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : null;

    const unit = await prisma.unit.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!unit) { sendNotFound(res, 'Unit'); return; }

    let ownerUserId: string | null = null;
    let ownerLabel: string | null = null;
    if (email) {
      const user = await prisma.user.findUnique({ where: { email }, select: { id: true, email: true } });
      if (!user) { sendError(res, 404, 'No registered user with that email'); return; }
      ownerUserId = user.id;
      ownerLabel = user.email;
    }

    const updated = await prisma.unit.update({
      where: { id: req.params.id },
      data: { ownerUserId, ownershipSource: ownerUserId ? 'PLATFORM_SOLD' : undefined },
      select: { id: true, ownerUserId: true },
    });

    await logAdminAction('ASSIGN_UNIT_OWNER', 'unit', req.params.id, { ownerUserId, email: ownerLabel }, authReq);
    sendSuccess(res, updated, ownerUserId ? `Unit assigned to ${ownerLabel}` : 'Unit owner cleared');
  })
);

export default router;

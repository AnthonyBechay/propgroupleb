import express, { type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { prisma } from '@propgroup/db';
import { authenticateToken, requireAdmin, requireCrm, canSeeMoney, redactMoney, stripMoneyInput, logAdminAction } from '../middleware/auth.js';
import { activeClientWhere } from '../utils/client-activity.js';
import { commissionFields, propertyBrokerTerms } from '../services/commission.service.js';
import { asyncHandler } from '../utils/errors.js';
import { sendSuccess, sendCreated, sendPaginated, sendNotFound, sendError } from '../utils/response.js';
import { parsePagination, buildPaginationResponse } from '../utils/pagination.js';
import type { AuthenticatedRequest } from '../types/index.js';
import { matchListingToLead, matchLeadToLead, SUPPLY_TYPES, DEMAND_TYPES, MATCH_MIN_SCORE, STRONG_MATCH_SCORE, PAIRABLE_STATUSES } from '../utils/lead-matching.js';
import { deriveLeadStatus, needsNewOptions, rejectionInsights } from '../utils/lead-pipeline.js';
import { reportLeadStage } from '../services/meta-conversions.service.js';
import { normaliseCountry } from '../utils/market.js';
import { markWebsiteItemsHandled } from '../services/website-items.service.js';
import { team, validAssignees } from '../services/assignment.service.js';
import { calendarChanged } from '../services/google-calendar.service.js';
import { bookCall, callTaker, cancelCall, describeCallTime, freeCallSlots, reassignCall } from '../services/call-booking.service.js';

// ─────────────────────────────────────────────────────────────────────────────
// CRM — the team's buyer/seller pipeline (replaces the follow-up spreadsheet).
// One pipeline across both markets: LEBANON (this site) and GEORGIA (propgrp.com).
// Every endpoint is admin-only.
// ─────────────────────────────────────────────────────────────────────────────

const router: Router = express.Router();

/**
 * Commission never leaves the building for a CRM_MANAGER.
 *
 * Done once here rather than at 24 call sites, because the failure mode of
 * "one endpoint forgot" is a salary figure in someone's network tab. The check
 * runs at send time, not now — `authenticateToken` hasn't populated req.user
 * yet at middleware-registration time.
 */
router.use((req: Request, res: Response, next) => {
  const json = res.json.bind(res);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  res.json = (body: any) => json(redactMoney(req, body));
  next();
});

const UNIT_KINDS = ['APARTMENT', 'STUDIO', 'DUPLEX', 'PENTHOUSE', 'VILLA', 'TOWNHOUSE', 'SHOP', 'OFFICE', 'SHOWROOM', 'WAREHOUSE', 'RESTAURANT', 'CLINIC', 'WHOLE_BUILDING', 'LAND_PARCEL', 'STORAGE', 'PARKING'] as const;
const LEAD_TYPES = ['BUYER', 'SELLER', 'RENTER', 'LANDLORD', 'INVESTOR'] as const;
const LEAD_STATUSES = ['NEW', 'ACTIVE', 'VIEWING', 'NEGOTIATING', 'WON', 'LOST', 'ARCHIVED'] as const;
const LEAD_SOURCES = ['MANUAL', 'INQUIRY', 'FAVORITE', 'SUBMISSION', 'REFERRAL', 'WHATSAPP', 'PHONE', 'WALK_IN', 'FACEBOOK_AD'] as const;
const SUB_STATUSES = ['SEARCHING', 'AWAITING_REPLY', 'NEEDS_OPTIONS', 'BUDGET_MISMATCH', 'FINANCING', 'PAUSED', 'DOCS_PENDING', 'PRICE_REVIEW', 'NO_RESPONSE'] as const;
const MARKETS = ['LEBANON', 'INTERNATIONAL'] as const;
const CHANNELS = ['CALL', 'WHATSAPP', 'EMAIL', 'MEETING', 'VIEWING', 'NOTE'] as const;

const leadSchema = z.object({
  market: z.enum(MARKETS).default('LEBANON'),
  type: z.enum(LEAD_TYPES).default('BUYER'),
  // A client can be selling one thing and buying another. `type` stays the
  // primary intent and is always intents[0].
  intents: z.array(z.enum(LEAD_TYPES)).optional(),
  // An investor is a buyer with a different motive, not a fifth type.
  isInvestor: z.boolean().optional(),
  status: z.enum(LEAD_STATUSES).default('ACTIVE'),
  subStatus: z.enum(SUB_STATUSES).optional().nullable(),
  source: z.enum(LEAD_SOURCES).default('MANUAL'),
  name: z.string().min(2).max(120),
  phone: z.string().max(40).optional().nullable(),
  email: z.string().email().max(160).optional().nullable().or(z.literal('')),
  whatsapp: z.string().max(40).optional().nullable(),
  askingFor: z.string().max(200).optional().nullable(),
  unitKinds: z.array(z.enum(UNIT_KINDS)).default([]),
  areas: z.array(z.string().max(80)).default([]),
  regions: z.array(z.string().max(50)).default([]),
  minBeds: z.number().int().min(0).max(20).optional().nullable(),
  budgetMin: z.number().min(0).optional().nullable(),
  budgetMax: z.number().min(0).optional().nullable(),
  currency: z.enum(['USD', 'LBP']).default('USD'),
  lastContactAt: z.string().optional().nullable(),
  contactIntervalDays: z.number().int().min(1).max(365).default(7),
  nextContactAt: z.string().optional().nullable(),
  nextContactNote: z.string().max(300).optional().nullable(),
  notes: z.string().max(5000).optional().nullable(),
  userId: z.string().optional().nullable(),
  listingId: z.string().optional().nullable(),
  // Who looks after them (user ids). Left out = unchanged.
  assignees: z.array(z.string().max(60)).max(10).optional(),
});

/**
 * Sub-statuses the team may set by hand. NEEDS_OPTIONS is deliberately absent:
 * "we've run out of things to show him" is only true once we've actually shown
 * him something, so it's derived from his shortlist rather than typed in.
 */
const MANUAL_SUB_STATUSES: readonly string[] = SUB_STATUSES.filter((s) => s !== 'NEEDS_OPTIONS');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toLeadData(data: z.infer<typeof leadSchema>): Record<string, any> {
  const last = data.lastContactAt ? new Date(data.lastContactAt) : null;
  const interval = data.contactIntervalDays;
  // The primary intent is whatever `type` says; the set always contains it, so
  // "is this client selling?" is one question with one answer everywhere.
  const intents = Array.from(new Set([data.type, ...(data.intents ?? [])]));

  return {
    market: data.market,
    type: data.type,
    intents,
    isInvestor: data.isInvestor ?? false,
    status: data.status,
    source: data.source,
    name: data.name.trim(),
    phone: data.phone || null,
    email: data.email || null,
    whatsapp: data.whatsapp || null,
    askingFor: data.askingFor || null,
    unitKinds: data.unitKinds,
    areas: data.areas,
    regions: data.regions,
    minBeds: data.minBeds ?? null,
    budgetMin: data.budgetMin ?? null,
    budgetMax: data.budgetMax ?? null,
    currency: data.currency,
    lastContactAt: last,
    contactIntervalDays: interval,
    // Only ever an appointment someone actually made — never derived from the
    // cadence, which used to mark every imported client overdue on day one.
    nextContactAt: data.nextContactAt ? new Date(data.nextContactAt) : null,
    nextContactNote: data.nextContactNote || null,
    subStatus: data.subStatus ?? null,
    notes: data.notes || null,
    userId: data.userId || null,
    listingId: data.listingId || null,
  };
}


/**
 * Attach a display subject to each opportunity. Rejected items are excluded
 * from the match endpoints by design, so the UI can't resolve their names from
 * there — we resolve them here instead.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
/** What a project needs to be scored, shown and priced. */
const PROJECT_SELECT = {
  id: true, ref: true, title: true, city: true, caza: true, neighborhood: true,
  mohafazat: true, images: true, country: true, kind: true,
  units: {
    select: {
      ref: true, kind: true, bedrooms: true, bathrooms: true, areaSqm: true, isUnitType: true,
      options: { select: { pricePerSqm: true, currency: true } },
    },
  },
} as const;

/**
 * Cheapest price for units sold off their options — pricePerSqm × area, the
 * same figure the storefront shows as "from $X" (see derivePrice in
 * utils/property-mapper.ts).
 */
function projectPrice(units: any[]): { price: number | null; currency: string | null } {
  let price: number | null = null;
  let currency: string | null = null;
  for (const u of units ?? []) {
    const area = Number(u.areaSqm ?? 0);
    for (const o of u.options ?? []) {
      const total = Math.round(Number(o.pricePerSqm ?? 0) * area);
      if (total > 0 && (price == null || total < price)) {
        price = total;
        currency = o.currency ?? 'USD';
      }
    }
  }
  return { price, currency };
}

/**
 * A project with no listing, scored as if it were one: each unit type is tried
 * as the thing on offer and the best fit represents the project. `isProject`
 * tells the UI to shortlist it by buildingId.
 */
function scoreProject(lead: any, project: any): { listing: any; match: ReturnType<typeof matchListingToLead> } {
  const { units, ...building } = project;
  const tries = (units?.length ? units : [null]).map((unit: any) => {
    const own = unit ? projectPrice([unit]) : projectPrice(units);
    const listing = {
      id: project.id, isProject: true, slug: null, headline: null, intent: 'FOR_SALE',
      price: own.price, currency: own.currency ?? 'USD', building, unit,
    };
    return { listing, match: matchListingToLead(lead, listing) };
  });
  const best = tries.sort((a: any, b: any) => b.match.score - a.match.score)[0];
  // Show the project's "from" price, not whichever unit happened to score best.
  const from = projectPrice(units);
  return { ...best, listing: { ...best.listing, price: from.price ?? best.listing.price, currency: from.currency ?? best.listing.currency } };
}

export async function hydrateOpportunities(opportunities: any[]): Promise<any[]> {
  if (opportunities.length === 0) return [];
  const listingIds = opportunities.map((o) => o.listingId).filter(Boolean) as string[];
  const buildingIds = opportunities.map((o) => o.buildingId).filter(Boolean) as string[];
  const leadIds = opportunities.map((o) => o.counterpartLeadId).filter(Boolean) as string[];
  const propertyIds = opportunities.map((o) => o.leadPropertyId).filter(Boolean) as string[];
  const properties = propertyIds.length
    ? await prisma.leadProperty.findMany({
        where: { id: { in: propertyIds } },
        include: { lead: { select: { id: true, name: true } } },
      })
    : [];
  const propertyById = new Map(properties.map((p: any) => [p.id, p]));

  const [listings, leads, projects] = await Promise.all([
    listingIds.length
      ? prisma.listing.findMany({
          where: { id: { in: listingIds } },
          select: {
            id: true, slug: true, headline: true, price: true, currency: true,
            building: { select: { ref: true, title: true, city: true, caza: true, country: true } },
            unit: {
              select: {
                ref: true,
                building: { select: { ref: true, title: true, city: true, caza: true, country: true } },
              },
            },
          },
        })
      : [],
    leadIds.length
      ? prisma.lead.findMany({
          where: { id: { in: leadIds } },
          select: { id: true, name: true, type: true, phone: true, whatsapp: true, askingFor: true },
        })
      : [],
    buildingIds.length
      ? prisma.building.findMany({ where: { id: { in: buildingIds } }, select: PROJECT_SELECT })
      : [],
  ]);

  const listingById = new Map(listings.map((x) => [x.id, x]));
  const leadById = new Map(leads.map((x) => [x.id, x]));
  const projectById = new Map(projects.map((x: any) => [x.id, x]));

  return opportunities.map((o) => {
    const listing = o.listingId ? listingById.get(o.listingId) : null;
    const counterpart = o.counterpartLeadId ? leadById.get(o.counterpartLeadId) : null;
    const property = o.leadPropertyId ? propertyById.get(o.leadPropertyId) : null;
    const project = o.buildingId ? projectById.get(o.buildingId) : null;
    const b = listing?.building ?? listing?.unit?.building;
    return {
      ...o,
      subject: property
        ? {
            kind: 'SELLER_PROPERTY',
            title: property.title || `${property.kind} — ${property.lead?.name ?? 'seller'}`,
            subtitle: (property.areas ?? []).join(', ') || null,
            url: property.externalUrl,
            id: property.id,
          }
        : o.externalTitle
        ? { kind: 'EXTERNAL', title: o.externalTitle, subtitle: 'Off-platform', url: o.externalUrl, id: null }
        : counterpart
        ? { kind: 'CLIENT', title: counterpart.name, subtitle: counterpart.askingFor ?? counterpart.type, id: counterpart.id }
        : listing
          ? {
              kind: 'LISTING',
              title: listing.headline || b?.title || 'Property',
              subtitle: [b?.city, b?.caza].filter(Boolean).join(', ') || null,
              // Unit code when the listing sells a unit, else the property code.
              ref: listing.unit?.ref ?? listing.building?.ref ?? null,
              slug: listing.slug,
              // The asking price, so the board can forecast what a deal is
              // worth before anyone has typed a commission.
              price: listing.price ?? null,
              currency: listing.currency ?? null,
              country: (listing.building ?? listing.unit?.building)?.country ?? null,
              id: listing.id,
            }
          : project
          ? {
              kind: 'PROJECT',
              title: project.title,
              subtitle: [project.neighborhood, project.city].filter(Boolean).join(', ') || null,
              ref: project.ref ?? null,
              ...projectPrice(project.units),
              country: project.country ?? null,
              id: project.id,
            }
          : { kind: 'UNKNOWN', title: 'No longer available', subtitle: null },
    };
  });
}

// ── GET / — pipeline list with filters ────────────────────────────────────────

router.get(
  '/',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const { page, limit, skip } = parsePagination(req.query as Record<string, string>);
    const q = req.query as Record<string, string>;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const where: Record<string, any> = {};
    if (q.market && MARKETS.includes(q.market as never)) where.market = q.market;
    if (q.type && LEAD_TYPES.includes(q.type as never)) where.type = q.type;
    if (q.status && LEAD_STATUSES.includes(q.status as never)) where.status = q.status;
    if (q.source && LEAD_SOURCES.includes(q.source as never)) where.source = q.source;

    // "overdue" = due a follow-up now (and still an open lead).
    if (q.overdue === 'true') {
      where.nextContactAt = { lte: new Date() };
      where.status = { notIn: ['WON', 'LOST', 'ARCHIVED'] };
    }
    if (q.search) {
      where.OR = [
        { name: { contains: q.search, mode: 'insensitive' } },
        { phone: { contains: q.search, mode: 'insensitive' } },
        { email: { contains: q.search, mode: 'insensitive' } },
        { askingFor: { contains: q.search, mode: 'insensitive' } },
        { notes: { contains: q.search, mode: 'insensitive' } },
        { areas: { has: q.search } },
      ];
    }

    // Default order: whatever was touched last, first. `updatedAt` moves on
    // create, edit, contact log and opportunity change, so it reads as "last
    // action on this client" without a second column to keep in sync.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let orderBy: any = [{ updatedAt: 'desc' }];
    if (q.sort === 'newest') orderBy = [{ createdAt: 'desc' }];
    else if (q.sort === 'name') orderBy = [{ name: 'asc' }];
    else if (q.sort === 'planned') orderBy = [{ nextContactAt: { sort: 'asc', nulls: 'last' } }];

    const [items, total] = await Promise.all([
      prisma.lead.findMany({
        where,
        orderBy,
        skip,
        take: limit,
        include: {
          _count: { select: { contacts: true } },
          opportunities: {
            select: {
              id: true, stage: true, viewingAt: true, listingId: true, buildingId: true,
              counterpartLeadId: true, matchScore: true, leadPropertyId: true,
              // What they actually bought, for the client directory.
              soldUnitRef: true, soldPrice: true, soldCurrency: true,
              commissionUsd: true, closedAt: true, externalTitle: true,
            },
          },
          properties: {
            select: {
              id: true, kind: true, title: true, status: true,
              soldPrice: true, commissionUsd: true, soldAt: true,
            },
          },
        },
      }),
      prisma.lead.count({ where }),
    ]);

    // Name whatever each closed deal was against, so the directory can say
    // "bought PG-1042" instead of "1 deal". Done in one query for the whole
    // page rather than per row.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const wonIds = (items as any[])
      .flatMap((l) => l.opportunities.filter((o: any) => o.stage === 'WON'))
      .map((o: any) => o.listingId)
      .filter(Boolean) as string[];

    const soldListings = wonIds.length
      ? await prisma.listing.findMany({
          where: { id: { in: wonIds } },
          select: {
            id: true, headline: true,
            building: { select: { ref: true, title: true, country: true } },
            unit: { select: { ref: true, building: { select: { ref: true, title: true, country: true } } } },
          },
        })
      : [];
    const byId = new Map(soldListings.map((l: any) => [l.id, l]));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const wonProjectIds = (items as any[])
      .flatMap((l) => l.opportunities.filter((o: any) => o.stage === 'WON'))
      .map((o: any) => o.buildingId)
      .filter(Boolean) as string[];
    const soldProjects = wonProjectIds.length
      ? await prisma.building.findMany({
          where: { id: { in: wonProjectIds } },
          select: { id: true, ref: true, title: true, country: true },
        })
      : [];
    const projectById = new Map(soldProjects.map((b: any) => [b.id, b]));

    // Which of these are in play right now — see utils/client-activity.ts.
    const activeIds = new Set(
      (await prisma.lead.findMany({
        where: { id: { in: (items as any[]).map((l) => l.id) }, ...activeClientWhere() },
        select: { id: true },
      })).map((l) => l.id)
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const withDeals = (items as any[]).map((l) => ({
      ...l,
      active: activeIds.has(l.id),
      deals: l.opportunities
        .filter((o: any) => o.stage === 'WON')
        .map((o: any) => {
          const li = o.listingId ? byId.get(o.listingId) : null;
          const b = li?.building ?? li?.unit?.building ?? (o.buildingId ? projectById.get(o.buildingId) : null);
          return {
            id: o.id,
            ref: li?.unit?.ref ?? b?.ref ?? null,
            title: li?.headline || b?.title || o.externalTitle || 'Deal',
            country: b?.country ?? null,
            unitRef: o.soldUnitRef,
            soldPrice: o.soldPrice,
            soldCurrency: o.soldCurrency,
            commissionUsd: o.commissionUsd,
            closedAt: o.closedAt,
          };
        }),
      // A seller's own stock that has sold.
      soldProperties: (l.properties ?? [])
        .filter((p: any) => p.status === 'SOLD')
        .map((p: any) => ({
          id: p.id, title: p.title, kind: p.kind,
          soldPrice: p.soldPrice, commissionUsd: p.commissionUsd, soldAt: p.soldAt,
        })),
    }));

    sendPaginated(res, withDeals, buildPaginationResponse(page, limit, total));
  })
);

// ── GET /stats — pipeline counters for the dashboard header ───────────────────

// ── GET /team — who a client can be assigned to ──────────────────────────────
router.get(
  '/team',
  authenticateToken,
  requireCrm,
  asyncHandler(async (_req: Request, res: Response) => {
    sendSuccess(res, await team());
  })
);

// ── POST /:id/assign — set who looks after a client ──────────────────────────
// Its own small route so a card can change it in one tap, without sending the
// whole client form back.
router.post(
  '/:id/assign',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const { userIds } = z.object({ userIds: z.array(z.string().max(60)).max(10) }).parse(req.body);
    const existing = await prisma.lead.findUnique({ where: { id: req.params.id }, select: { id: true, name: true } });
    if (!existing) { sendNotFound(res, 'Lead'); return; }
    const assignees = await validAssignees(userIds);
    await prisma.lead.update({ where: { id: existing.id }, data: { assignees } });
    await logAdminAction('ASSIGN_LEAD', 'lead', existing.id, { name: existing.name, assignees }, req as AuthenticatedRequest);
    sendSuccess(res, { id: existing.id, assignees });
  })
);

// ── Free calls (services/call-booking.service.ts) ────────────────────────────
// GET /calls/slots?takerId= — free 15-minute times for the next working days.
router.get(
  '/calls/slots',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const q = z.object({ takerId: z.string().max(60).optional(), leadId: z.string().max(60).optional(), from: z.coerce.date().optional() }).parse(req.query);
    const takerId = (q.takerId && (await validAssignees([q.takerId]))[0]) || (await callTaker());
    if (!takerId) { sendSuccess(res, { takerId: null, slots: [] }); return; }
    const lead = q.leadId ? await prisma.lead.findUnique({ where: { id: q.leadId }, select: { whatsapp: true, phone: true } }) : null;
    const slots = await freeCallSlots(takerId, { days: 5, all: true, from: q.from });
    sendSuccess(res, {
      takerId,
      slots: slots.map((at) => ({ at: at.toISOString(), label: describeCallTime(at, lead?.whatsapp ?? lead?.phone) })),
    });
  })
);

// POST /:id/call — book or move a client's free call.
router.post(
  '/:id/call',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const data = z.object({ at: z.string().max(40), takerId: z.string().max(60).optional().nullable(), note: z.string().max(300).optional() }).parse(req.body);
    const booked = await bookCall(req.params.id, new Date(data.at), {
      takerId: data.takerId,
      note: data.note,
      by: [authReq.user?.firstName, authReq.user?.lastName].filter(Boolean).join(' ') || authReq.user?.email,
    });
    await logAdminAction('BOOK_CALL', 'lead', req.params.id, { at: data.at, takerId: booked.takerId }, authReq);
    sendSuccess(res, { at: booked.at.toISOString(), takerId: booked.takerId, label: booked.label });
  })
);

// PATCH /:id/call — give the call to someone else on the team.
router.patch(
  '/:id/call',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const { takerId } = z.object({ takerId: z.string().max(60) }).parse(req.body);
    await reassignCall(req.params.id, takerId);
    await logAdminAction('REASSIGN_CALL', 'lead', req.params.id, { takerId }, req as AuthenticatedRequest);
    sendSuccess(res, { takerId });
  })
);

// DELETE /:id/call — cancel it.
router.delete(
  '/:id/call',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    await cancelCall(req.params.id);
    await logAdminAction('CANCEL_CALL', 'lead', req.params.id, {}, req as AuthenticatedRequest);
    sendSuccess(res, null);
  })
);

router.get(
  '/stats',
  authenticateToken,
  requireCrm,
  asyncHandler(async (_req: Request, res: Response) => {
    const openStatuses = { notIn: ['WON', 'LOST', 'ARCHIVED'] as string[] };
    // "Due" now means a follow-up someone actually planned, not a date invented
    // from a cadence — so the number means something when it's non-zero.
    const [total, dueFollowUps, byMarket, byStatus, active, activeByMarket] = await Promise.all([
      prisma.lead.count({ where: { status: openStatuses as never } }),
      prisma.lead.count({ where: { nextContactAt: { lte: new Date() }, status: openStatuses as never } }),
      prisma.lead.groupBy({ by: ['market'], _count: { _all: true }, where: { status: openStatuses as never } }),
      prisma.lead.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.lead.count({ where: activeClientWhere() }),
      prisma.lead.groupBy({ by: ['market'], _count: { _all: true }, where: activeClientWhere() }),
    ]);

    sendSuccess(res, {
      openLeads: total,
      // Open AND something happening — the number to quote. See client-activity.ts.
      activeLeads: active,
      activeByMarket: Object.fromEntries(activeByMarket.map((r) => [r.market, r._count._all])),
      dueFollowUps,
      byMarket: Object.fromEntries(byMarket.map((r) => [r.market, r._count._all])),
      byStatus: Object.fromEntries(byStatus.map((r) => [r.status, r._count._all])),
    });
  })
);

// ── GET /earnings — what we actually made ────────────────────────────────────
// Commission is stored in USD on the closed record, so mixed-currency asking
// prices don't have to be converted at report time (and a stale FX rate can't
// quietly change last quarter's numbers).

router.get(
  '/earnings',
  authenticateToken,
  // The office's takings — ADMIN and above only.
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string>;
    const months = Math.min(Number(q.months ?? 12) || 12, 60);
    const since = new Date();
    since.setMonth(since.getMonth() - months);

    // Two places record a sale: the buyer-side opportunity that closed, and a
    // seller's own property. They're different sides of possibly the same deal,
    // so they're reported separately rather than summed into one misleading
    // figure.
    const [deals, soldProperties] = await Promise.all([
      prisma.leadOpportunity.findMany({
        where: { stage: 'WON', closedAt: { gte: since } },
        include: { lead: { select: { id: true, name: true, market: true, type: true } } },
        orderBy: { closedAt: 'desc' },
      }),
      prisma.leadProperty.findMany({
        where: { status: 'SOLD', soldAt: { gte: since } },
        include: { lead: { select: { id: true, name: true, market: true } } },
        orderBy: { soldAt: 'desc' },
      }),
    ]);

    const sum = (rows: Array<{ commissionUsd: number | null }>) =>
      rows.reduce((t, r) => t + (r.commissionUsd ?? 0), 0);

    // Month buckets for a simple trend line.
    const byMonth = new Map<string, number>();
    const bucket = (d: Date | null, amount: number | null) => {
      if (!d || !amount) return;
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      byMonth.set(key, (byMonth.get(key) ?? 0) + amount);
    };
    for (const d of deals) bucket(d.closedAt, d.commissionUsd);
    for (const p of soldProperties) bucket(p.soldAt, p.commissionUsd);

    // Which channels actually pay. They buy Facebook ads and had no way to see
    // whether those leads ever close — the join is source × commission and the
    // answer decides where the ad budget goes.
    const allLeads = await prisma.lead.findMany({
      select: { id: true, source: true, createdAt: true, status: true },
      where: { createdAt: { gte: since } },
      take: 5000,
    });
    const sourceOf = new Map(allLeads.map((l) => [l.id, l.source]));

    const bySource = new Map<string, { leads: number; won: number; commissionUsd: number }>();
    const bump = (key: string, patch: Partial<{ leads: number; won: number; commissionUsd: number }>) => {
      const row = bySource.get(key) ?? { leads: 0, won: 0, commissionUsd: 0 };
      bySource.set(key, {
        leads: row.leads + (patch.leads ?? 0),
        won: row.won + (patch.won ?? 0),
        commissionUsd: row.commissionUsd + (patch.commissionUsd ?? 0),
      });
    };
    for (const l of allLeads) bump(l.source, { leads: 1, won: l.status === 'WON' ? 1 : 0 });
    for (const d of deals) {
      const src = sourceOf.get(d.leadId);
      if (src) bump(src, { commissionUsd: d.commissionUsd ?? 0 });
    }

    sendSuccess(res, {
      months,
      bySource: Array.from(bySource.entries())
        .map(([source, v]) => ({
          source,
          ...v,
          // Nothing closed yet reads as 0%, not as a missing number.
          conversionPct: v.leads > 0 ? Math.round((v.won / v.leads) * 100) : 0,
          commissionPerLead: v.leads > 0 ? Math.round(v.commissionUsd / v.leads) : 0,
        }))
        .sort((a, b) => b.commissionUsd - a.commissionUsd || b.leads - a.leads),
      buyerSide: {
        count: deals.length,
        commissionUsd: sum(deals),
        volumeUsd: deals.reduce((t, d) => t + (d.soldCurrency === 'USD' ? d.soldPrice ?? 0 : 0), 0),
      },
      sellerSide: {
        count: soldProperties.length,
        commissionUsd: sum(soldProperties),
        volumeUsd: soldProperties.reduce((t, p) => t + (p.currency === 'USD' ? p.soldPrice ?? 0 : 0), 0),
      },
      totalCommissionUsd: sum(deals) + sum(soldProperties),
      byMonth: Array.from(byMonth.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([month, commissionUsd]) => ({ month, commissionUsd })),
      recent: [
        ...deals.slice(0, 20).map((d) => ({
          id: d.id, kind: 'DEAL' as const, client: d.lead?.name ?? null, market: d.lead?.market ?? null,
          closedAt: d.closedAt, soldPrice: d.soldPrice, currency: d.soldCurrency, commissionUsd: d.commissionUsd,
        })),
        ...soldProperties.slice(0, 20).map((p) => ({
          id: p.id, kind: 'PROPERTY' as const, client: p.lead?.name ?? null, market: p.lead?.market ?? null,
          closedAt: p.soldAt, soldPrice: p.soldPrice, currency: p.currency, commissionUsd: p.commissionUsd,
        })),
      ].sort((a, b) => new Date(b.closedAt ?? 0).getTime() - new Date(a.closedAt ?? 0).getTime()),
    });
  })
);

// ── GET /overview — the state of the business in one call ────────────────────
// Not vanity metrics: every number here is something a broker would act on or
// answer to. Deliberately one round trip, because the dashboard is the first
// thing opened in the morning.

router.get(
  '/overview',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const open = { notIn: ['WON', 'LOST', 'ARCHIVED'] as string[] };
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);
    const DAY = 24 * 60 * 60 * 1000;
    const twoWeeks = new Date(Date.now() - 14 * DAY);
    // Everything below is about clients in play (utils/client-activity.ts).
    // Counting every open record said "125 open clients" for a board of a few
    // dozen, and "never called" counted every contact ever imported.
    const active = activeClientWhere();

    const [
      byStatus, byMarket, byType, bySubStatus,
      liveDeals, viewingsBooked, feedbackOwed, neverCalled, goingCold,
      wonThisMonth,
      projectStock,
      activeCount, openCount,
    ] = await Promise.all([
      prisma.lead.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.lead.groupBy({ by: ['market'], _count: { _all: true }, where: active }),
      prisma.lead.groupBy({ by: ['type'], _count: { _all: true }, where: active }),
      prisma.lead.groupBy({ by: ['subStatus'], _count: { _all: true }, where: active }),

      // Deals actually in motion — the board's deal columns, nothing shortlisted.
      prisma.leadOpportunity.count({ where: { stage: { in: ['VIEWING_BOOKED', 'VIEWED', 'INTERESTED', 'OFFER_MADE', 'RESERVED'] } } }),
      prisma.leadOpportunity.count({ where: { stage: 'VIEWING_BOOKED' } }),
      prisma.leadOpportunity.count({ where: { stage: 'VIEWED' } }),
      // Came in the last two weeks with no chat and nobody has called: a lead form.
      prisma.lead.count({ where: { status: open as never, lastContactAt: null, createdAt: { gte: twoWeeks }, conversations: { none: {} } } }),
      // A live deal nobody has touched in two weeks — business slipping, not an old contact.
      prisma.lead.count({
        where: {
          status: open as never,
          opportunities: { some: { stage: { in: ['VIEWING_BOOKED', 'VIEWED', 'INTERESTED', 'OFFER_MADE'] }, updatedAt: { lt: twoWeeks } } },
          OR: [{ lastContactAt: null }, { lastContactAt: { lt: twoWeeks } }],
          conversations: { none: { lastMessageAt: { gte: twoWeeks } } },
        },
      }),

      prisma.leadOpportunity.count({ where: { stage: 'WON', closedAt: { gte: monthStart } } }),

      // Repeatable unit types and how many clients have bought one — the shape
      // of a development we resell, as opposed to a one-off flat.
      prisma.unit.findMany({
        where: { isUnitType: true },
        select: {
          id: true, kind: true, name: true,
          building: { select: { id: true, ref: true, title: true, country: true } },
          listings: { select: { id: true } },
        },
      }),
      prisma.lead.count({ where: active }),
      prisma.lead.count({ where: { status: open as never } }),
    ]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tally = (rows: any[], key: string) =>
      Object.fromEntries(rows.map((r) => [r[key] ?? 'NONE', r._count._all]));

    // How many clients have closed on each type — the number a broker reports.
    const listingIds = projectStock.flatMap((u: any) => u.listings.map((l: any) => l.id));
    const soldByListing = listingIds.length
      ? await prisma.leadOpportunity.groupBy({
          by: ['listingId'],
          where: { stage: 'WON', listingId: { in: listingIds } },
          _count: { _all: true },
        })
      : [];
    const soldMap = new Map(soldByListing.map((r: any) => [r.listingId, r._count._all]));

    const stock = projectStock
      .map((u: any) => ({
        buildingId: u.building?.id,
        ref: u.building?.ref,
        title: u.building?.title,
        country: u.building?.country,
        kind: u.kind,
        name: u.name,
        sold: u.listings.reduce((t: number, l: any) => t + (soldMap.get(l.id) ?? 0), 0),
      }))
      .sort((a, b) => b.sold - a.sold);

    sendSuccess(res, {
      activeClients: activeCount,
      dormantClients: Math.max(0, openCount - activeCount),
      pipeline: tally(byStatus, 'status'),
      byMarket: tally(byMarket, 'market'),
      byType: tally(byType, 'type'),
      waitingOn: tally(bySubStatus, 'subStatus'),
      inMotion: { liveDeals, viewingsBooked, feedbackOwed },
      needsAttention: { neverCalled, goingCold },
      wonThisMonth,
      projectStock: stock,
      // Commission is redacted for roles that may not see it, so the shape is
      // the same for everyone and the UI needs no special case.
      canSeeMoney: canSeeMoney(req),
    });
  })
);

// ── GET /untapped — clients who have matches nobody has acted on yet ─────────
// The opposite of "needs new options": these clients have real potential
// sitting in our inventory (or in a counterpart client) that has never been
// shortlisted. Computed in one pass so the board can flag them.

router.get(
  '/untapped',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string>;
    // Only strong matches count here. A badge reading "40 to explore" is a
    // badge nobody acts on; the drawer still lists the near-misses for anyone
    // who wants to dig.
    const minScore = Number(q.minScore ?? STRONG_MATCH_SCORE);
    // Cap what we report — past a handful the exact number stops changing what
    // the broker does next.
    const CAP = 9;

    const openLeads = await prisma.lead.findMany({
      where: { status: { notIn: ['WON', 'LOST', 'ARCHIVED'] as never } },
      include: {
        opportunities: { select: { listingId: true, counterpartLeadId: true, leadId: true } },
        properties: { where: { status: { in: ['AVAILABLE', 'RESERVED'] as never } } },
      },
      take: 1000,
    });
    if (openLeads.length === 0) { sendSuccess(res, { counts: {}, total: 0 }); return; }

    const listings = await prisma.listing.findMany({
      where: { status: 'ACTIVE', visibility: 'PUBLIC' },
      take: 400,
      select: {
        id: true, price: true, intent: true,
        building: { select: { city: true, caza: true, neighborhood: true, mohafazat: true } },
        unit: {
          select: {
            kind: true, bedrooms: true,
            building: { select: { city: true, caza: true, neighborhood: true, mohafazat: true } },
          },
        },
      },
    });

    // Pairings are symmetric — a rejection recorded from either side counts for
    // both, so build one global set of already-paired lead couples.
    const pairedKey = (a: string, b: string) => [a, b].sort().join('::');
    const pairedCouples = new Set<string>();
    const shownListings = new Map<string, Set<string>>();
    for (const lead of openLeads) {
      for (const o of lead.opportunities) {
        if (o.counterpartLeadId) pairedCouples.add(pairedKey(o.leadId, o.counterpartLeadId));
        if (o.listingId) {
          if (!shownListings.has(o.leadId)) shownListings.set(o.leadId, new Set());
          shownListings.get(o.leadId)!.add(o.listingId);
        }
      }
    }

    const counts: Record<string, number> = {};
    for (const lead of openLeads) {
      const isDemand = DEMAND_TYPES.includes(lead.type);
      const seen = shownListings.get(lead.id) ?? new Set<string>();
      let n = 0;

      // Live inventory — only relevant to clients who are looking, in Lebanon.
      if (isDemand && lead.market === 'LEBANON') {
        for (const listing of listings) {
          if (n >= CAP) break;
          if (seen.has(listing.id)) continue;
          if (matchListingToLead(lead, listing).score >= minScore) n++;
        }
      }

      // Counterpart clients — relevant to both sides.
      const counterpartTypes = isDemand ? SUPPLY_TYPES : DEMAND_TYPES;
      for (const other of openLeads) {
        if (n >= CAP) break;
        if (other.id === lead.id) continue;
        if (other.market !== lead.market) continue;
        if (!counterpartTypes.includes(other.type)) continue;
        if (pairedCouples.has(pairedKey(lead.id, other.id))) continue;
        const m = isDemand ? matchLeadToLead(lead, other) : matchLeadToLead(other, lead);
        if (m.score >= minScore) n++;
      }

      if (n > 0) counts[lead.id] = Math.min(n, CAP);
    }

    sendSuccess(res, { counts, total: Object.keys(counts).length });
  })
);

// ── GET /agenda — everything that needs the team today ───────────────────────
// Viewings booked, viewings done with no feedback recorded, and clients whose
// options are exhausted and are waiting on us for something new.

router.get(
  '/agenda',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string>;
    const marketWhere = q.market && MARKETS.includes(q.market as never) ? { market: q.market as never } : {};

    const in7Days = new Date();
    in7Days.setDate(in7Days.getDate() + 7);

    const goneColdBefore = new Date();
    goneColdBefore.setDate(goneColdBefore.getDate() - 21);
    const newSince = new Date();
    newSince.setDate(newSince.getDate() - 3);

    const [upcomingCalls, upcomingViewings, awaitingFeedbackOps, leadsWithOps, dueFollowUpsAll, freshLeads, goingCold] = await Promise.all([
      // Booked free calls from 15 minutes ago (one under way) to a week ahead.
      prisma.lead.findMany({
        where: { nextContactKind: 'CALL', nextContactAt: { gte: new Date(Date.now() - 15 * 60 * 1000), lte: in7Days }, ...marketWhere },
        orderBy: { nextContactAt: 'asc' },
        take: 50,
        select: {
          id: true, name: true, phone: true, whatsapp: true, market: true, type: true,
          nextContactAt: true, nextContactNote: true, nextContactKind: true, nextContactBy: true,
        },
      }),
      prisma.leadOpportunity.findMany({
        where: { stage: 'VIEWING_BOOKED', viewingAt: { lte: in7Days } },
        orderBy: { viewingAt: 'asc' },
        take: 50,
        include: { lead: { select: { id: true, name: true, phone: true, market: true } } },
      }),
      prisma.leadOpportunity.findMany({
        where: { stage: 'VIEWED' },
        orderBy: { viewedAt: 'asc' },
        take: 50,
        include: { lead: { select: { id: true, name: true, phone: true, market: true } } },
      }),
      prisma.lead.findMany({
        where: { status: { notIn: ['NEW', 'WON', 'LOST', 'ARCHIVED'] as never }, ...marketWhere },
        select: { id: true, name: true, phone: true, market: true, status: true, opportunities: { select: { stage: true } } },
        take: 500,
      }),

      // Follow-ups someone actually planned and that are now due.
      prisma.lead.findMany({
        where: {
          nextContactAt: { lte: new Date() },
          status: { notIn: ['WON', 'LOST', 'ARCHIVED'] as never },
          ...marketWhere,
        },
        orderBy: { nextContactAt: 'asc' },
        take: 50,
        select: {
          id: true, name: true, phone: true, whatsapp: true, market: true, type: true,
          nextContactAt: true, nextContactNote: true, nextContactKind: true, nextContactBy: true,
        },
      }),

      // Came in over the last few days and nobody has spoken to them yet. This
      // is the most perishable thing in the CRM — a lead nobody called.
      prisma.lead.findMany({
        where: {
          createdAt: { gte: newSince },
          lastContactAt: null,
          status: { notIn: ['WON', 'LOST', 'ARCHIVED'] as never },
          // Nobody logs a call for a WhatsApp chat, so "no contact logged" listed
          // every chat client — already talked to, often already in a deal —
          // as never called. A chat is worked from the board's "To answer";
          // a deal means somebody has spoken to them.
          conversations: { none: {} },
          opportunities: { none: { stage: { notIn: ['SUGGESTED', 'REJECTED'] as never } } },
          ...marketWhere,
        },
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: {
          id: true, name: true, phone: true, whatsapp: true, market: true, type: true,
          source: true, createdAt: true, askingFor: true,
        },
      }),

      // Live clients nobody has touched in three weeks — quietly the biggest
      // source of lost business, and invisible on a board sorted by activity.
      prisma.lead.findMany({
        where: {
          lastContactAt: { lt: goneColdBefore },
          nextContactAt: null,
          status: { notIn: ['WON', 'LOST', 'ARCHIVED'] as never },
          ...marketWhere,
        },
        orderBy: { lastContactAt: 'asc' },
        take: 30,
        select: {
          id: true, name: true, phone: true, whatsapp: true, market: true, type: true,
          lastContactAt: true, askingFor: true,
        },
      }),
    ]);

    const needsOptions = leadsWithOps
      .filter((l) => needsNewOptions(l, l.opportunities))
      .map(({ opportunities, ...l }) => l);

    sendSuccess(res, {
      upcomingViewings: upcomingViewings.filter((o) => !q.market || o.lead.market === q.market),
      awaitingFeedback: awaitingFeedbackOps.filter((o) => !q.market || o.lead.market === q.market),
      needsNewOptions: needsOptions,
      upcomingCalls,
      // A call under way or ahead is listed once, under calls.
      dueFollowUps: dueFollowUpsAll.filter((l) => !upcomingCalls.some((c) => c.id === l.id)),
      freshLeads,
      goingCold,
    });
  })
);

// ── GET /export.csv — download the pipeline as a spreadsheet ─────────────────

/**
 * Take a sold property off the market.
 *
 * Deliberately does **not** touch a repeatable unit type. Abroad we broker
 * stock we don't own: "1 bedroom" in a development is a template many clients
 * buy, and marking it sold because one client bought one would remove it from
 * every other client's matches. Which actual apartment they got is recorded on
 * the deal (`soldUnitRef`), not by retiring the type.
 */
async function markListingSold(listingId: string, closedAt: Date): Promise<void> {
  const listing = await prisma.listing.findUnique({
    where: { id: listingId },
    select: {
      id: true, intent: true, subjectType: true, buildingId: true,
      unit: { select: { id: true, isUnitType: true, buildingId: true } },
    },
  });
  if (!listing) return;

  // A rental that "closes" is let, not sold, and the unit comes back later.
  const rented = listing.intent === 'FOR_RENT';

  if (listing.unit) {
    // A repeatable type never sells out — see the doc comment above.
    if (listing.unit.isUnitType) return;
    await prisma.unit.update({
      where: { id: listing.unit.id },
      data: { lifecycle: (rented ? 'RENTED' : 'SOLD') as never },
    });
  } else if (listing.buildingId && !rented) {
    // Building.status is a build stage (off-plan / new / resale), not a sale
    // state, so the sale is recorded by soldAt and by hiding it.
    await prisma.building.update({
      where: { id: listing.buildingId },
      data: { soldAt: closedAt, visibility: 'HIDDEN' as never },
    });
  }

  // ListingStatus has no SOLD — a finished listing is CLOSED. Its visibility
  // stays: public detail pages still open a CLOSED listing for old links.
  // (This used to set visibility 'PRIVATE', which is not a PropertyVisibility
  // value, so every sale recorded against a listing threw half-way through.)
  await prisma.listing.update({
    where: { id: listing.id },
    data: { status: 'CLOSED' as never, closedAt },
  });

  const buildingId = listing.unit?.buildingId ?? listing.buildingId;
  if (buildingId && !rented) await retireIfSoldOut(buildingId, closedAt);
}

/**
 * A deal on a whole property rather than a listing — what the chat assistant,
 * the website and ad enquiries create (`deal-sync.service.ts`). Abroad that
 * used to be safe to ignore, because everything there was a project of
 * repeatable types. Ready apartments abroad are real stock that sells once, so
 * winning the deal has to take the apartment off the market, or it stays on
 * propgrp.com after it is sold.
 *
 * Which apartment: the one named on the deal ("Which apartment did they get?",
 * matched on its PG- code), else the only one left. With several left and none
 * named, nothing is touched rather than guessing. Repeatable types are never
 * touched. Lebanon is unchanged: its stock is sold through listings.
 */
async function markBuildingDealSold(buildingId: string, soldUnitRef: string | null | undefined, closedAt: Date): Promise<void> {
  const building = await prisma.building.findUnique({
    where: { id: buildingId },
    select: {
      id: true, country: true,
      units: { select: { id: true, ref: true, isUnitType: true, lifecycle: true } },
    },
  });
  if (!building || building.country === 'LEBANON') return;

  const open = building.units.filter((u) => !u.isUnitType && !['SOLD', 'RENTED'].includes(u.lifecycle));
  if (open.length === 0) return;
  const named = (soldUnitRef ?? '').trim().toUpperCase();
  const unit =
    (named ? open.find((u) => u.ref && named.includes(u.ref.toUpperCase())) : undefined) ??
    (open.length === 1 ? open[0] : undefined);
  if (!unit) return;

  await prisma.$transaction([
    prisma.unit.update({ where: { id: unit.id }, data: { lifecycle: 'SOLD' as never } }),
    prisma.listing.updateMany({
      where: { unitId: unit.id, status: { in: ['ACTIVE', 'UNDER_OFFER', 'DRAFT'] as never } },
      data: { status: 'CLOSED' as never, closedAt, closingReason: 'Sold through the CRM' },
    }),
  ]);
  await retireIfSoldOut(buildingId, closedAt);
}

/**
 * Abroad the storefront shows properties, not listings, so a property whose
 * every apartment is sold has to leave propgrp.com itself. A project with
 * repeatable types never sells out and is never retired here.
 */
async function retireIfSoldOut(buildingId: string, closedAt: Date): Promise<void> {
  const building = await prisma.building.findUnique({
    where: { id: buildingId },
    select: { country: true, soldAt: true, units: { select: { isUnitType: true, lifecycle: true } } },
  });
  if (!building || building.country === 'LEBANON' || building.soldAt) return;
  if (building.units.length === 0) return;
  if (building.units.some((u) => u.isUnitType || u.lifecycle !== 'SOLD')) return;
  await prisma.building.update({
    where: { id: buildingId },
    data: { soldAt: closedAt, visibility: 'HIDDEN' as never },
  });
}

/** A deal just became a sale: take what it sold off the market. */
async function takeSoldStockOffMarket(
  deal: { listingId: string | null; buildingId: string | null; soldUnitRef: string | null },
  closedAt: Date,
): Promise<void> {
  if (deal.listingId) await markListingSold(deal.listingId, closedAt);
  else if (deal.buildingId) await markBuildingDealSold(deal.buildingId, deal.soldUnitRef, closedAt);
}

// ── GET /deals — every live deal, for the pipeline board ─────────────────────
//
// The board used to be a pipeline of *clients*, which cannot express the thing
// this business actually does: one client is viewing an apartment in Achrafieh
// and negotiating a studio in Batumi at the same time. A stage belongs to the
// deal, not the person, so the board reads deals and groups them by client.

router.get(
  '/deals',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string>;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const where: Record<string, any> = {};

    // Ruled-out deals are history, not pipeline. `includeRejected` brings them
    // back for the rare "what did we show them" question.
    if (q.includeRejected !== 'true') where.stage = { not: 'REJECTED' };

    // Closed business stops being pipeline after a while, but the board still
    // shows recent wins so a closed deal doesn't vanish the moment it lands.
    const wonSince = new Date();
    wonSince.setMonth(wonSince.getMonth() - Number(q.wonMonths ?? 3));

    if (q.market && MARKETS.includes(q.market as never)) {
      where.lead = { ...(where.lead ?? {}), market: q.market };
    }
    if (q.stage && STAGES.includes(q.stage as never)) where.stage = q.stage;

    const opportunities = await prisma.leadOpportunity.findMany({
      where: {
        ...where,
        OR: [
          { stage: { notIn: ['WON', 'REJECTED'] as never } },
          { stage: 'WON' as never, closedAt: { gte: wonSince } },
          { stage: 'WON' as never, closedAt: null },
          ...(q.includeRejected === 'true' ? [{ stage: 'REJECTED' as never }] : []),
        ],
      },
      orderBy: [{ updatedAt: 'desc' }],
      // Bounded: the query string is not a licence to read the whole table at once.
      take: Math.min(1000, Math.max(1, Number(q.limit) || 400)),
      include: {
        lead: {
          select: {
            id: true, name: true, type: true, isInvestor: true, market: true,
            phone: true, whatsapp: true, email: true, status: true,
            nextContactAt: true, lastContactAt: true,
            flaggedAt: true, flagNote: true, flaggedBy: true,
            assignees: true,
          },
        },
      },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const hydrated = await hydrateOpportunities(opportunities as any[]);

    // Pair each hydrated deal back with its client. hydrateOpportunities
    // preserves order, so index alignment is safe.
    // Whether each client has a chat, and whether something in it is waiting —
    // so a card can say "they wrote back" without opening the client.
    const leadIds = [...new Set(opportunities.map((o) => o.leadId))];
    const chats = leadIds.length
      ? await prisma.conversation.findMany({
          where: { leadId: { in: leadIds } },
          select: { leadId: true, unreadCount: true, lastMessageAt: true },
        })
      : [];
    const chatOf = new Map<string, { unread: number; lastMessageAt: Date }>();
    for (const c of chats) {
      const row = chatOf.get(c.leadId as string) ?? { unread: 0, lastMessageAt: c.lastMessageAt };
      row.unread += c.unreadCount;
      if (c.lastMessageAt > row.lastMessageAt) row.lastMessageAt = c.lastMessageAt;
      chatOf.set(c.leadId as string, row);
    }

    const deals = hydrated.map((o: any, i: number) => ({
      ...o,
      lead: (opportunities[i] as any).lead,
      chat: chatOf.get(opportunities[i].leadId) ?? null,
    }));

    sendSuccess(res, deals);
  })
);

// CSV with a UTF-8 BOM so Excel opens Arabic/accented names correctly.

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = String(v);
  // Neutralise spreadsheet formula injection. A client name saved as
  // `=HYPERLINK(...)` or `+cmd|...` is a live formula the moment someone opens
  // the export in Excel, and this file is full of attacker-supplied text —
  // every inquiry form on the public site lands in it. The leading tab keeps
  // the value readable while making the cell inert.
  if (/^[=+\-@\t\r]/.test(s)) s = `\t${s}`;
  return /[",\n\r\t]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

router.get(
  '/export.csv',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const where: Record<string, any> = {};
    if (q.market && MARKETS.includes(q.market as never)) where.market = q.market;
    if (q.status && LEAD_STATUSES.includes(q.status as never)) where.status = q.status;

    const leads = await prisma.lead.findMany({ where, orderBy: { createdAt: 'desc' }, take: 5000 });

    const headers = [
      'Client Name', 'Client Type', 'Market', 'Status', 'Source', 'Asking For',
      'Property Types', 'Areas', 'Regions', 'Beds', 'Budget Min / Asking Price', 'Budget Max', 'Currency',
      'Phone', 'WhatsApp', 'Email',
      'Last Contact Date', 'Planned Follow-up', 'Follow-up Note', 'Sub-status',
      'Notes / Actions', 'Created',
    ];

    const iso = (d: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : '');
    const rows = leads.map((l) =>
      [
        l.name, l.type, l.market, l.status, l.source, l.askingFor,
        l.unitKinds.join(' | '), l.areas.join(' | '), l.regions.join(' | '),
        l.minBeds, l.budgetMin, l.budgetMax, l.currency,
        l.phone, l.whatsapp, l.email,
        iso(l.lastContactAt), iso(l.nextContactAt), l.nextContactNote, l.subStatus,
        l.notes, iso(l.createdAt),
      ].map(csvCell).join(',')
    );

    const csv = '\uFEFF' + [headers.join(','), ...rows].join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="propgroup-crm-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(csv);
  })
);

// ── GET /:id — detail with contact history ────────────────────────────────────

router.get(
  '/:id',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const lead = await prisma.lead.findUnique({
      where: { id: req.params.id },
      include: {
        contacts: { orderBy: { contactedAt: 'desc' } },
        googleContact: { select: { note: true } },
        opportunities: { orderBy: { updatedAt: 'desc' } },
        properties: {
          orderBy: { createdAt: 'desc' },
          // A seller's property can point at the real catalogue record. Without
          // this the row rendered as the free text somebody typed, with no way
          // to tell whether it was actually on the site.
          include: {
            listing: {
              select: {
                id: true, slug: true, headline: true, status: true,
                building: { select: { ref: true, title: true, city: true } },
                unit: { select: { ref: true, building: { select: { ref: true, title: true, city: true } } } },
              },
            },
          },
        },
        // Catalogue stock this client actually owns. Narrow projection — the
        // drawer lists it, it doesn't render the whole property.
        ownedBuildings: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true, ref: true, title: true, slug: true, country: true,
            city: true, caza: true, status: true, visibility: true, images: true,
          },
        },
      },
    });
    if (!lead) { sendNotFound(res, 'Lead'); return; }

    sendSuccess(res, {
      ...lead,
      opportunities: await hydrateOpportunities(lead.opportunities),
      insights: rejectionInsights(lead.opportunities),
      needsNewOptions: needsNewOptions(lead, lead.opportunities),
    });
  })
);

// ── GET /:id/matches — live listings that fit what this lead wants ────────────
// Simple, explainable matching: market/intent + unit kind + budget + location.

router.get(
  '/:id/matches',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const lead = await prisma.lead.findUnique({ where: { id: req.params.id } });
    if (!lead) { sendNotFound(res, 'Lead'); return; }

    // Georgia investors are matched against the investment catalogue rather
    // than this site's listings — that stock lives on propgrp.com, but the CRM
    // still has to be able to answer "what can I offer this client".
    // A client's market is a preference, not a wall. A Georgian investor who
    // asks about a Beirut apartment is an ordinary conversation, and refusing
    // to show it because of a field on their record is the CRM getting in the
    // way. `?country=` narrows deliberately; otherwise everything is eligible
    // and their own market simply ranks first.
    const askedCountry = normaliseCountry(req.query.country);
    const narrowTo = askedCountry && askedCountry !== 'ALL' ? askedCountry : null;

    // `?q=` is the broker looking for something specific by name ("Orbi City",
    // PG-1059, Gonio). Suggestions are only the top of a scored list, so a
    // search limited to them could never find a project that scored low —
    // searching goes to the whole bookable stock instead, regardless of score,
    // market, visibility or what this client has already been shown.
    const q = String(req.query.q ?? '').trim();
    const searching = q.length >= 2;

    // Never re-suggest something this client has already been shown or ruled
    // out — that's the whole point of tracking opportunities.
    const seen = searching
      ? []
      : await prisma.leadOpportunity.findMany({
          where: { leadId: lead.id, OR: [{ listingId: { not: null } }, { buildingId: { not: null } }] },
          select: { listingId: true, buildingId: true },
        });
    const seenIds = seen.map((o) => o.listingId!).filter(Boolean);
    const seenProjectIds = seen.map((o) => o.buildingId!).filter(Boolean);

    const text = { contains: q, mode: 'insensitive' as const };
    const buildingText = [
      { title: text }, { ref: text }, { city: text }, { neighborhood: text }, { caza: text },
    ];

    // Pull a broad candidate pool (cheap filters only) and rank it in memory —
    // scoring is what decides relevance, not a hard SQL filter, so a client
    // still sees near-misses that are worth a phone call.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const where: Record<string, any> = searching
      ? {
          status: { in: ['ACTIVE', 'UNDER_OFFER'] },
          OR: [
            { headline: text },
            { slug: text },
            { unit: { ref: text } },
            ...buildingText.map((b) => ({ building: b })),
            ...buildingText.map((b) => ({ unit: { building: b } })),
          ],
        }
      : {
          status: 'ACTIVE',
          visibility: 'PUBLIC',
          ...(narrowTo
            ? {
                OR: [
                  { building: { country: narrowTo as never } },
                  { unit: { building: { country: narrowTo as never } } },
                ],
              }
            : {}),
        };
    if (seenIds.length) where.id = { notIn: seenIds };

    // Projects sold off their unit options have no listing at all — that is all
    // Georgian stock. Looking only at listings meant a Batumi client could
    // never be offered Batumi, whatever the ranking. A project that does have a
    // live listing is already covered by it above.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const projectWhere: Record<string, any> = {
      AND: [
        { listings: { none: { status: { in: ['ACTIVE', 'UNDER_OFFER'] } } } },
        { units: { none: { listings: { some: { status: { in: ['ACTIVE', 'UNDER_OFFER'] } } } } } },
        ...(searching
          ? [{ OR: [...buildingText, { units: { some: { ref: text } } }] }]
          : [
              { visibility: 'PUBLIC' },
              { units: { some: { options: { some: {} } } } },
              ...(narrowTo ? [{ country: narrowTo }] : []),
              ...(seenProjectIds.length ? [{ id: { notIn: seenProjectIds } }] : []),
            ]),
      ],
    };
    const projects = await prisma.building.findMany({
      where: projectWhere,
      take: searching ? 60 : 200,
      orderBy: { createdAt: 'desc' },
      select: PROJECT_SELECT,
    });

    const candidates = await prisma.listing.findMany({
      where,
      take: searching ? 60 : 400,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true, slug: true, headline: true, price: true, currency: true, intent: true,
        building: { select: { ref: true, title: true, city: true, caza: true, neighborhood: true, mohafazat: true, images: true, country: true, kind: true } },
        unit: {
          select: {
            ref: true, kind: true, bedrooms: true, bathrooms: true, areaSqm: true,
            // A repeatable type stays matchable no matter how many clients buy
            // one — we're the broker, not the developer counting stock.
            isUnitType: true,
            building: { select: { ref: true, title: true, city: true, caza: true, neighborhood: true, mohafazat: true, images: true, country: true, kind: true } },
          },
        },
      },
    });

    const MIN_SCORE = Number(req.query.minScore ?? MATCH_MIN_SCORE);
    // Their own market ranks first on a tie, but never excludes the other.
    const homeCountry = lead.market === 'INTERNATIONAL' ? null : 'LEBANON';
    const sameMarket = (l: any) => {
      const c = l.building?.country ?? l.unit?.building?.country ?? 'LEBANON';
      return homeCountry ? c === homeCountry : c !== 'LEBANON';
    };

    // Market leads, score orders within it. Market used to be only a tiebreak,
    // so a Batumi investor with no areas on file — where location isn't scored
    // at all — got Lebanese flats that happened to fit the budget as their top
    // suggestions. The other market still follows; it's just never first.
    const scored = [
      ...candidates.map((listing) => ({ listing, match: matchListingToLead(lead, listing) })),
      ...projects.map((project) => scoreProject(lead, project)),
    ]
      .filter((r) => searching || r.match.score >= MIN_SCORE)
      .sort((a, b) =>
        Number(sameMarket(b.listing)) - Number(sameMarket(a.listing)) ||
        b.match.score - a.match.score
      )
      .slice(0, searching ? 60 : 20);

    sendSuccess(res, scored);
  })
);

// ── GET /:id/lead-matches — other clients who are the other side of the deal ──
// A buyer looking in Achrafieh and a seller with an Achrafieh apartment are a
// potential introduction long before anything is listed publicly.

router.get(
  '/:id/lead-matches',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    // When this lead is the supply side, its own properties are what gets
    // scored, so they have to be loaded here too.
    const lead = await prisma.lead.findUnique({
      where: { id: req.params.id },
      include: { properties: { where: { status: { in: ['AVAILABLE', 'RESERVED'] as never } } } },
    });
    if (!lead) { sendNotFound(res, 'Lead'); return; }

    const isDemand = DEMAND_TYPES.includes(lead.type);
    const counterpartTypes = isDemand ? SUPPLY_TYPES : DEMAND_TYPES;

    // A pairing is symmetric: it's stored once (from whichever side started it)
    // but must hide the other client from BOTH profiles. Querying only
    // `leadId = this lead` left the rejected counterpart visible on the other
    // side, so we look in both directions.
    const paired = await prisma.leadOpportunity.findMany({
      where: {
        OR: [
          { leadId: lead.id, counterpartLeadId: { not: null } },
          { counterpartLeadId: lead.id },
        ],
      },
      select: { leadId: true, counterpartLeadId: true },
    });
    const pairedIds = paired
      .flatMap((o) => [o.leadId, o.counterpartLeadId])
      .filter((id): id is string => !!id && id !== lead.id);

    const counterparts = await prisma.lead.findMany({
      where: {
        id: { notIn: [lead.id, ...pairedIds] },
        market: lead.market,
        type: { in: counterpartTypes as never },
        status: { in: PAIRABLE_STATUSES as never },
      },
      take: 300,
      orderBy: { createdAt: 'desc' },
      // A seller is matched on what he actually has on the market, not on the
      // single set of fields that used to stand in for it.
      include: { properties: { where: { status: { in: ['AVAILABLE', 'RESERVED'] as never } } } },
    });

    const MIN_SCORE = Number(req.query.minScore ?? MATCH_MIN_SCORE);
    const scored = counterparts
      .map((other) => ({
        lead: other,
        // Always score demand-side wants against supply-side offering.
        match: isDemand ? matchLeadToLead(lead, other) : matchLeadToLead(other, lead),
      }))
      .filter((r) => r.match.score >= MIN_SCORE)
      .sort((a, b) => b.match.score - a.match.score)
      .slice(0, 20);

    sendSuccess(res, scored);
  })
);

// ── POST / — create a lead ────────────────────────────────────────────────────

router.post(
  '/',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const data = leadSchema.parse(req.body);

    const lead = await prisma.lead.create({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      data: {
        ...toLeadData(data),
        createdBy: authReq.user?.id ?? null,
        // Whoever typed them in looks after them, unless they said otherwise.
        assignees: data.assignees ? await validAssignees(data.assignees) : authReq.user?.id ? [authReq.user.id] : [],
      } as any,
    });

    await logAdminAction('CREATE_LEAD', 'lead', lead.id, { name: lead.name, market: lead.market }, authReq);
    sendCreated(res, lead, 'Lead created');
  })
);

// ── PUT /:id — update a lead ──────────────────────────────────────────────────

router.put(
  '/:id',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const existing = await prisma.lead.findUnique({ where: { id: req.params.id }, select: { id: true, nextContactAt: true } });
    if (!existing) { sendNotFound(res, 'Lead'); return; }

    const data = leadSchema.partial().parse(req.body);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const patch: Record<string, any> = { ...data };
    if (data.email === '') patch.email = null;
    if (data.assignees) patch.assignees = await validAssignees(data.assignees);
    // Stamp when the relationship closed, and clear it if it reopens — the
    // board uses this to show only recent wins.
    if (data.status) {
      patch.closedAt = ['WON', 'LOST'].includes(data.status) ? new Date() : null;
    }
    if (data.lastContactAt !== undefined) patch.lastContactAt = data.lastContactAt ? new Date(data.lastContactAt) : null;
    if (data.nextContactAt !== undefined) {
      patch.nextContactAt = data.nextContactAt ? new Date(data.nextContactAt) : null;
      // Moved or cleared by hand in the form: a reminder now, not a booked
      // call — calls are moved with "Book a call", which checks the times.
      if ((patch.nextContactAt?.getTime() ?? null) !== (existing.nextContactAt?.getTime() ?? null)) {
        patch.nextContactKind = null;
        patch.nextContactBy = null;
      }
    }

    // Derived sub-statuses are earned, not typed: "needs new options" means
    // everything we showed him is ruled out, which only his shortlist can say.
    if (data.subStatus && !MANUAL_SUB_STATUSES.includes(data.subStatus)) {
      const shown = await prisma.leadOpportunity.count({ where: { leadId: req.params.id } });
      if (shown === 0) {
        sendError(res, 400, 'Shortlist a property for this client before marking them as needing new options.');
        return;
      }
    }

    const lead = await prisma.lead.update({ where: { id: req.params.id }, data: patch });
    // The status and the planned contact are what the pipeline history shows.
    await logAdminAction('UPDATE_LEAD', 'lead', lead.id, {
      name: lead.name,
      ...(data.status ? { status: data.status } : {}),
      ...(data.nextContactAt !== undefined ? { nextContactAt: data.nextContactAt } : {}),
    }, authReq);
    sendSuccess(res, lead, 'Lead updated');
  })
);

// ── POST /:id/contact — log a contact and roll the follow-up date forward ─────

const contactSchema = z.object({
  channel: z.enum(CHANNELS).default('CALL'),
  body: z.string().min(1).max(4000),
  outcome: z.string().max(200).optional().nullable(),
  contactedAt: z.string().optional().nullable(),
  // Optional overrides applied alongside the log entry
  status: z.enum(LEAD_STATUSES).optional(),
  subStatus: z.enum(SUB_STATUSES).optional().nullable(),
  contactIntervalDays: z.number().int().min(1).max(365).optional(),
  // "Call him back Monday" — captured at the moment you'd actually know it.
  nextContactAt: z.string().optional().nullable(),
  nextContactNote: z.string().max(300).optional().nullable(),
});

router.post(
  '/:id/contact',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const lead = await prisma.lead.findUnique({ where: { id: req.params.id } });
    if (!lead) { sendNotFound(res, 'Lead'); return; }

    const data = contactSchema.parse(req.body);
    const contactedAt = data.contactedAt ? new Date(data.contactedAt) : new Date();
    const interval = data.contactIntervalDays ?? lead.contactIntervalDays;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await prisma.$transaction(async (tx: any) => {
      await tx.leadContact.create({
        data: {
          leadId: lead.id,
          channel: data.channel,
          body: data.body,
          outcome: data.outcome || null,
          contactedAt,
          createdBy: authReq.user?.id ?? null,
        },
      });
      return tx.lead.update({
        where: { id: lead.id },
        data: {
          lastContactAt: contactedAt,
          contactIntervalDays: interval,
          // Only what the team explicitly planned. Passing null clears a plan
          // that has now been honoured; omitting it leaves any plan alone.
          ...(data.nextContactAt !== undefined
            ? {
                nextContactAt: data.nextContactAt ? new Date(data.nextContactAt) : null,
                nextContactNote: data.nextContactAt ? data.nextContactNote || null : null,
                // A plan written with the contact is a reminder; a booked call is made with "Book a call".
                nextContactKind: null,
                nextContactBy: null,
              }
            : {}),
          ...(data.subStatus !== undefined ? { subStatus: data.subStatus } : {}),
          // First touch moves an untouched lead into the active pipeline.
          status: data.status ?? (lead.status === 'NEW' ? 'ACTIVE' : lead.status),
        },
        include: { contacts: { orderBy: { contactedAt: 'desc' } } },
      });
    });

    await markWebsiteItemsHandled(lead.id);
    await logAdminAction('LOG_LEAD_CONTACT', 'lead', lead.id, { channel: data.channel }, authReq);
    sendSuccess(res, result, 'Contact logged');
  })
);

// ── POST /:id/note — jot something down without claiming you called ──────────
// A note and a contact are different events. Filing "he mentioned his brother
// is also looking" as a contact would reset the last-spoke clock and hide the
// fact that nobody has actually rung him in three weeks.

const noteSchema = z.object({ body: z.string().min(1).max(4000) });

router.post(
  '/:id/note',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const lead = await prisma.lead.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!lead) { sendNotFound(res, 'Lead'); return; }

    const data = noteSchema.parse(req.body);
    const note = await prisma.leadContact.create({
      data: {
        leadId: lead.id,
        channel: 'NOTE',
        body: data.body.trim(),
        contactedAt: new Date(),
        createdBy: authReq.user?.id ?? null,
      },
    });
    // Touch the lead so the board's "last action" sort sees it.
    await prisma.lead.update({ where: { id: lead.id }, data: { updatedAt: new Date() } });

    await logAdminAction('ADD_LEAD_NOTE', 'lead', lead.id, {}, authReq);
    sendCreated(res, note, 'Note added');
  })
);

// ── Seller properties — a seller usually has more than one thing on offer ────

const leadPropertySchema = z.object({
  kind: z.enum(UNIT_KINDS).default('APARTMENT'),
  title: z.string().max(200).optional().nullable(),
  areas: z.array(z.string().max(80)).default([]),
  region: z.string().max(50).optional().nullable(),
  askingPrice: z.number().min(0).optional().nullable(),
  currency: z.enum(['USD', 'LBP']).default('USD'),
  bedrooms: z.number().int().min(0).max(20).optional().nullable(),
  areaSqm: z.number().min(0).optional().nullable(),
  status: z.enum(['AVAILABLE', 'RESERVED', 'SOLD', 'WITHDRAWN']).default('AVAILABLE'),
  listingId: z.string().optional().nullable(),
  externalUrl: z.string().url().max(500).optional().nullable().or(z.literal('')),
  notes: z.string().max(2000).optional().nullable(),
  soldPrice: z.number().min(0).optional().nullable(),
  commissionUsd: z.number().min(0).optional().nullable(),
  soldAt: z.string().optional().nullable(),
});

router.post(
  '/:id/properties',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const lead = await prisma.lead.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!lead) { sendNotFound(res, 'Lead'); return; }

    const data = leadPropertySchema.parse(stripMoneyInput(req, req.body ?? {}));
    const property = await prisma.leadProperty.create({
      data: {
        ...data,
        leadId: lead.id,
        externalUrl: data.externalUrl || null,
        // Marking it sold without a date would leave it out of every report.
        soldAt: data.soldAt ? new Date(data.soldAt) : data.status === 'SOLD' ? new Date() : null,
      },
    });
    await logAdminAction('CREATE_LEAD_PROPERTY', 'lead', lead.id, { propertyId: property.id }, authReq);
    sendCreated(res, property, 'Property added');
  })
);

router.patch(
  '/properties/:pid',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const existing = await prisma.leadProperty.findUnique({ where: { id: req.params.pid } });
    if (!existing) { sendNotFound(res, 'Property'); return; }

    const data = leadPropertySchema.partial().parse(stripMoneyInput(req, req.body ?? {}));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const patch: Record<string, any> = { ...data };
    if (data.externalUrl !== undefined) patch.externalUrl = data.externalUrl || null;
    if (data.soldAt !== undefined) patch.soldAt = data.soldAt ? new Date(data.soldAt) : null;
    // Stamp the sale date on the transition, so reports have something to group by.
    if (data.status === 'SOLD' && !existing.soldAt && !data.soldAt) patch.soldAt = new Date();
    if (data.status && data.status !== 'SOLD') patch.soldAt = null;

    const property = await prisma.leadProperty.update({ where: { id: req.params.pid }, data: patch });
    await logAdminAction('UPDATE_LEAD_PROPERTY', 'lead', existing.leadId, { propertyId: property.id }, authReq);
    sendSuccess(res, property, 'Property updated');
  })
);

router.delete(
  '/properties/:pid',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const existing = await prisma.leadProperty.findUnique({ where: { id: req.params.pid } });
    if (!existing) { sendNotFound(res, 'Property'); return; }
    await prisma.leadProperty.delete({ where: { id: req.params.pid } });
    await logAdminAction('DELETE_LEAD_PROPERTY', 'lead', existing.leadId, { propertyId: req.params.pid }, authReq);
    sendSuccess(res, { id: req.params.pid }, 'Property removed');
  })
);

// ── DELETE /:id ───────────────────────────────────────────────────────────────

router.delete(
  '/:id',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const existing = await prisma.lead.findUnique({
      where: { id: req.params.id },
      select: { id: true, name: true, _count: { select: { opportunities: true, properties: true } } },
    });
    if (!existing) { sendNotFound(res, 'Lead'); return; }

    // Deleting a client cascades to every deal they ever had. That is almost
    // never what someone means when they click a bin next to one card, so a
    // client with history has to be deleted deliberately: the caller must say
    // how much it is about to destroy.
    const attached = existing._count.opportunities + existing._count.properties;
    if (attached > 0 && req.query.confirmDeals !== String(existing._count.opportunities)) {
      sendError(
        res,
        409,
        `${existing.name} has ${existing._count.opportunities} deal(s) and ${existing._count.properties} propert(ies). ` +
          'Deleting the client deletes all of them. Confirm explicitly to proceed.'
      );
      return;
    }

    await prisma.lead.delete({ where: { id: req.params.id } });
    await logAdminAction(
      'DELETE_LEAD', 'lead', req.params.id,
      { name: existing.name, cascadedDeals: existing._count.opportunities },
      authReq
    );
    sendSuccess(res, { id: req.params.id }, 'Lead deleted');
  })
);

// ── POST /from-inquiry/:inquiryId — turn a website inquiry into a lead ───────
// One click from the Inquiries screen: pulls the contact details and the
// property they asked about into the pipeline instead of retyping them.

router.post(
  '/from-inquiry/:inquiryId',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const inquiry = await prisma.propertyInquiry.findUnique({
      where: { id: req.params.inquiryId },
      include: {
        building: { select: { title: true, city: true, caza: true, mohafazat: true, country: true } },
      },
    });
    if (!inquiry) { sendNotFound(res, 'Inquiry'); return; }

    // Don't create a duplicate if this person is already in the pipeline.
    const existing = await prisma.lead.findFirst({
      where: {
        OR: [
          ...(inquiry.phone ? [{ phone: inquiry.phone }] : []),
          ...(inquiry.email ? [{ email: inquiry.email }] : []),
        ],
      },
    });
    if (existing) { sendSuccess(res, existing, 'This client is already in the CRM'); return; }

    const now = new Date();
    const lead = await prisma.lead.create({
      data: {
        // A Georgian project's enquiry was filed under Lebanon.
        market: inquiry.building && inquiry.building.country !== 'LEBANON' ? 'INTERNATIONAL' : 'LEBANON',
        type: 'BUYER',
        status: 'ACTIVE',
        subStatus: 'AWAITING_REPLY',
        source: 'INQUIRY',
        name: inquiry.name,
        phone: inquiry.phone,
        email: inquiry.email,
        askingFor: inquiry.building?.title ? `Enquired about ${inquiry.building.title}` : null,
        areas: [inquiry.building?.city, inquiry.building?.caza].filter(Boolean) as string[],
        regions: inquiry.building?.mohafazat ? [inquiry.building.mohafazat] : [],
        notes: inquiry.message,
        userId: inquiry.userId,
        // They contacted us, we haven't replied — lastContactAt stays null so
        // the card reads "never contacted" rather than claiming we called.
        contactIntervalDays: 3,
        createdBy: authReq.user?.id ?? null,
      },
    });

    await logAdminAction('CREATE_LEAD_FROM_INQUIRY', 'lead', lead.id, { inquiryId: inquiry.id }, authReq);
    sendCreated(res, lead, 'Client added to CRM');
  })
);

// ── Opportunities — one client's interest in one specific property ───────────
// A failed viewing rules out that property and returns the client to the
// search; it never ends the relationship.

const STAGES = [
  'SUGGESTED', 'SHARED', 'VIEWING_BOOKED', 'VIEWED',
  'INTERESTED', 'OFFER_MADE', 'RESERVED', 'WON', 'REJECTED',
] as const;
const REJECTION_REASONS = [
  'PRICE_TOO_HIGH', 'TOO_SMALL', 'TOO_BIG', 'LOCATION', 'CONDITION', 'LAYOUT',
  'FLOOR_LEVEL', 'NO_PARKING', 'NOISE', 'NO_VIEW', 'NO_ELEVATOR', 'BUILDING_QUALITY',
  'CHANGED_MIND', 'BOUGHT_ELSEWHERE', 'UNAVAILABLE', 'OTHER',
] as const;

/**
 * Recompute the client's pipeline status and sub-status from their live deals.
 *
 * Always writes, even when nothing changed, so `updatedAt` reflects the
 * shortlist edit — the board sorts on "last action", and shortlisting a
 * property for someone is very much an action.
 */
export async function syncLeadStatus(leadId: string) {
  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    include: { opportunities: { select: { stage: true } } },
  });
  if (!lead) return;

  // Every deal change passes through here, so this is where Meta hears that an
  // ad lead reached a viewing or closed. Not awaited: the board must not wait
  // on Meta, and the call logs its own failures.
  void reportLeadStage(leadId);

  const next = deriveLeadStatus(lead.status, lead.opportunities);
  const status = next ?? lead.status;

  // NEEDS_OPTIONS is owned by the pipeline: it goes on when everything shown is
  // ruled out and comes straight back off the moment we shortlist something.
  // Any other sub-status is the team's, so we leave it alone.
  let subStatus = lead.subStatus;
  if (needsNewOptions({ status }, lead.opportunities)) subStatus = 'NEEDS_OPTIONS' as never;
  else if (lead.subStatus === 'NEEDS_OPTIONS') subStatus = null;

  await prisma.lead.update({
    where: { id: leadId },
    data: {
      status: status as never,
      subStatus,
      ...(next && ['WON', 'LOST'].includes(next) ? { closedAt: new Date() } : {}),
      ...(next && !['WON', 'LOST'].includes(next) ? { closedAt: null } : {}),
      // A viewing or anything past it means whatever they were on hold for is
      // resolved; left on, the card would come back to "On hold" with a stale
      // note the day that deal is ruled out.
      ...(lead.holdAt && lead.opportunities.some((o) => ['VIEWING_BOOKED', 'VIEWED', 'INTERESTED', 'OFFER_MADE', 'RESERVED', 'WON'].includes(o.stage))
        ? { holdAt: null, holdKind: null, holdNote: null }
        : {}),
    },
  });
}

const opportunitySchema = z.object({
  listingId: z.string().optional().nullable(),
  // A project with no listing (Georgian off-plan stock).
  buildingId: z.string().optional().nullable(),
  counterpartLeadId: z.string().optional().nullable(),
  leadPropertyId: z.string().optional().nullable(),
  // Off-platform stock — a Batumi studio on propgrp.com, another agency's
  // listing, a private sale. Clients buy these, so the CRM has to record them.
  externalTitle: z.string().max(200).optional().nullable(),
  externalUrl: z.string().url().max(500).optional().nullable().or(z.literal('')),
  stage: z.enum(STAGES).default('SUGGESTED'),
  matchScore: z.number().int().min(0).max(100).optional().nullable(),
  viewingAt: z.string().optional().nullable(),
  feedback: z.string().max(2000).optional().nullable(),
  // What it sold for and what we made. Commission is USD so a book quoted in
  // mixed currencies still adds up.
  soldPrice: z.number().min(0).optional().nullable(),
  soldCurrency: z.enum(['USD', 'LBP']).optional(),
  commissionUsd: z.number().min(0).optional().nullable(),
  // Which apartment it turned out to be, and when it actually closed. A sale
  // is usually entered days later, so the date has to be settable.
  soldUnitRef: z.string().max(200).optional().nullable(),
  closedAt: z.string().optional().nullable(),
  // Commission terms — percentages of the price; null = the project's/market's.
  sellerPct: z.number().min(0).max(100).optional().nullable(),
  buyerPct: z.number().min(0).max(100).optional().nullable(),
  brokerId: z.string().optional().nullable(),
  brokerPct: z.number().min(0).max(100).optional().nullable(),
  paidPct: z.number().min(0).max(100).optional().nullable(),
  payoutAtPct: z.number().min(0).max(100).optional().nullable(),
  commissionReceivedAt: z.string().optional().nullable(),
  brokerTakes: z.enum(['SHARE', 'SELLER_SIDE', 'BUYER_SIDE']).optional().nullable(),
  // The client's payment plan: down payment %, months of instalments, first payment.
  downPaymentPct: z.number().min(0).max(100).optional().nullable(),
  planMonths: z.number().int().min(0).max(240).optional().nullable(),
  planStartAt: z.string().optional().nullable(),
});

// GET /:id/history — what happened to this client, newest first: every move on
// the board, deal, status change and assistant setting, with who did it.
// Built from the audit log, which already recorded all of it but showed it
// nowhere — so nobody could answer "who moved Joe to Negotiating, and when?".
router.get(
  '/:id/history',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const lead = await prisma.lead.findUnique({
      where: { id: req.params.id },
      select: { id: true, createdAt: true, source: true, adId: true, adLabel: true, conversations: { select: { id: true, adId: true } } },
    });
    if (!lead) { sendNotFound(res, 'Lead'); return; }
    const conversationIds = lead.conversations.map((c) => c.id);
    const entries = await prisma.adminAuditLog.findMany({
      where: {
        OR: [
          { targetType: 'lead', targetId: lead.id },
          ...(conversationIds.length ? [{ targetType: 'Conversation', targetId: { in: conversationIds } }] : []),
        ],
        // Reading a thread is not something that happened to the client.
        NOT: { action: { in: ['INBOX_MARK_READ'] } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: { admin: { select: { firstName: true, lastName: true, email: true } } },
    });
    sendSuccess(res, {
      createdAt: lead.createdAt,
      source: lead.source,
      fromAd: Boolean(lead.adId || lead.adLabel || lead.conversations.some((c) => c.adId)),
      adLabel: lead.adLabel,
      entries: entries.map((e) => ({
        id: e.id,
        at: e.createdAt,
        action: e.action,
        details: e.details,
        by: [e.admin.firstName, e.admin.lastName].filter(Boolean).join(' ') || e.admin.email,
      })),
    });
  })
);

// POST /:id/opportunities — shortlist a property (or a counterpart client)
router.post(
  '/:id/opportunities',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const lead = await prisma.lead.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!lead) { sendNotFound(res, 'Lead'); return; }

    const data = opportunitySchema.parse(stripMoneyInput(req, req.body ?? {}));
    if (!data.listingId && !data.buildingId && !data.counterpartLeadId && !data.leadPropertyId && !data.externalTitle) {
      sendError(res, 400, 'Say what this is: a listing, a project, a client, a seller property, or an external property');
      return;
    }

    // Idempotent: re-adding an existing pairing just returns it. Only pairings
    // with a unique key can repeat — with none (an external or seller-property
    // deal) the lookup used to be `{ leadId }` alone, which matched whatever
    // deal the client already had and silently returned that instead.
    const pairing = data.listingId
      ? { listingId: data.listingId }
      : data.buildingId
        ? { buildingId: data.buildingId }
        : data.counterpartLeadId
          ? { counterpartLeadId: data.counterpartLeadId }
          : null;
    const existing = pairing
      ? await prisma.leadOpportunity.findFirst({ where: { leadId: lead.id, ...pairing } })
      : null;
    // The property's broker comes with it unless this deal says otherwise
    // (an explicit null is "no broker") or already has one.
    if (data.brokerId === undefined && !existing?.brokerId) {
      const inherited = await propertyBrokerTerms(data.buildingId, data.listingId);
      if (inherited) {
        data.brokerId = inherited.brokerId;
        if (data.brokerTakes === undefined) data.brokerTakes = inherited.brokerTakes;
        if (data.brokerPct === undefined) data.brokerPct = inherited.brokerPct;
      }
    }
    if (existing) {
      // Recording a sale against something already shortlisted must update it,
      // not silently return the untouched row and lose the figures.
      if (data.stage === 'WON') {
        const closed = await prisma.leadOpportunity.update({
          where: { id: existing.id },
          data: {
            stage: 'WON',
            soldPrice: data.soldPrice ?? existing.soldPrice,
            soldCurrency: data.soldCurrency ?? existing.soldCurrency,
            commissionUsd: data.commissionUsd ?? existing.commissionUsd,
            soldUnitRef: data.soldUnitRef || existing.soldUnitRef,
            closedAt: data.closedAt ? new Date(data.closedAt) : (existing.closedAt ?? new Date()),
            ...termsData({ ...data, brokerPct: await brokerShare(data.brokerId, data.brokerPct), brokerTakes: await brokerTakesFor(data.brokerId, data.brokerTakes) }),
            ...(await commissionFields({
              ...existing, ...termsData(data), stage: 'WON', leadId: lead.id,
              brokerPct: (await brokerShare(data.brokerId, data.brokerPct)) ?? existing.brokerPct,
              soldPrice: data.soldPrice ?? existing.soldPrice,
              soldCurrency: data.soldCurrency ?? existing.soldCurrency,
              commissionUsd: data.commissionUsd ?? existing.commissionUsd,
            } as never, data.commissionUsd != null || (data.soldPrice == null && data.sellerPct == null && data.buyerPct == null),
              !AGREED.includes(existing.stage))),
          },
        });
        if (existing.stage !== 'WON') await takeSoldStockOffMarket(closed, closed.closedAt ?? new Date());
        await syncLeadStatus(lead.id);
        await logAdminAction('CLOSE_OPPORTUNITY', 'lead', lead.id, { opportunityId: closed.id }, authReq);
        sendSuccess(res, closed, 'Sale recorded');
        return;
      }
      sendSuccess(res, existing, 'Already on the shortlist');
      return;
    }

    const terms = termsData({ ...data, brokerPct: await brokerShare(data.brokerId, data.brokerPct), brokerTakes: await brokerTakesFor(data.brokerId, data.brokerTakes) });
    const money = await commissionFields({
      stage: data.stage, leadId: lead.id, buildingId: data.buildingId, listingId: data.listingId,
      soldPrice: data.soldPrice ?? null, soldCurrency: data.soldCurrency ?? 'USD', commissionUsd: data.commissionUsd ?? null,
      sellerPct: data.sellerPct ?? null, buyerPct: data.buyerPct ?? null,
      brokerPct: (terms.brokerPct as number | null | undefined) ?? null, payoutAtPct: data.payoutAtPct ?? null,
      brokerTakes: (terms.brokerTakes as never) ?? null, brokerId: data.brokerId ?? null,
    }, data.commissionUsd != null);
    const opportunity = await prisma.leadOpportunity.create({
      data: {
        ...terms,
        ...money,
        leadId: lead.id,
        listingId: data.listingId || null,
        buildingId: data.buildingId || null,
        counterpartLeadId: data.counterpartLeadId || null,
        leadPropertyId: data.leadPropertyId || null,
        // The schema has always accepted these; the create silently dropped
        // them, so "record a sale" saved a blank opportunity — no title, no
        // price, no commission. Everything the caller sends is persisted.
        externalTitle: data.externalTitle || null,
        externalUrl: data.externalUrl || null,
        stage: data.stage,
        matchScore: data.matchScore ?? null,
        viewingAt: data.viewingAt ? new Date(data.viewingAt) : null,
        feedback: data.feedback || null,
        soldPrice: data.soldPrice ?? null,
        soldCurrency: data.soldCurrency ?? 'USD',
        commissionUsd: money.commissionUsd !== undefined ? money.commissionUsd : (data.commissionUsd ?? null),
        soldUnitRef: data.soldUnitRef || null,
        // A closed deal always has a date: the one given, else today.
        closedAt: data.closedAt
          ? new Date(data.closedAt)
          : data.stage === 'WON'
            ? new Date()
            : null,
        createdBy: authReq.user?.id ?? null,
      },
    });

    if (opportunity.stage === 'WON') await takeSoldStockOffMarket(opportunity, opportunity.closedAt ?? new Date());
    await syncLeadStatus(lead.id);
    if (opportunity.viewingAt) calendarChanged();
    const [named] = await hydrateOpportunities([opportunity]);
    await logAdminAction('CREATE_OPPORTUNITY', 'lead', lead.id, {
      opportunityId: opportunity.id, title: named?.subject?.title ?? null, stage: opportunity.stage,
      ...(opportunity.viewingAt ? { viewingAt: opportunity.viewingAt } : {}),
    }, authReq);
    sendCreated(res, opportunity, 'Added to shortlist');
  })
);

// PATCH /opportunities/:oid — move the deal along, book a viewing, or record
// the outcome. Rejecting sends the client back to searching automatically.
const opportunityUpdateSchema = z.object({
  stage: z.enum(STAGES).optional(),
  viewingAt: z.string().optional().nullable(),
  // What happens next, and by when. Empty = done, or nothing planned.
  nextStep: z.string().trim().max(200).optional().nullable(),
  nextStepAt: z.string().datetime().optional().nullable(),
  rejectionReason: z.enum(REJECTION_REASONS).optional().nullable(),
  feedback: z.string().max(2000).optional().nullable(),
  // Recorded when the deal closes.
  soldPrice: z.number().min(0).optional().nullable(),
  soldCurrency: z.enum(['USD', 'LBP']).optional(),
  commissionUsd: z.number().min(0).optional().nullable(),
  externalTitle: z.string().max(200).optional().nullable(),
  externalUrl: z.string().url().max(500).optional().nullable().or(z.literal('')),
  // Which apartment it turned out to be — "Studio 1204, 12th floor".
  soldUnitRef: z.string().max(200).optional().nullable(),
  // Deals get recorded days after they close, so the date must be settable.
  closedAt: z.string().optional().nullable(),
  // Commission terms — percentages of the price; null = the project's/market's.
  sellerPct: z.number().min(0).max(100).optional().nullable(),
  buyerPct: z.number().min(0).max(100).optional().nullable(),
  brokerId: z.string().optional().nullable(),
  brokerPct: z.number().min(0).max(100).optional().nullable(),
  paidPct: z.number().min(0).max(100).optional().nullable(),
  payoutAtPct: z.number().min(0).max(100).optional().nullable(),
  commissionReceivedAt: z.string().optional().nullable(),
  brokerTakes: z.enum(['SHARE', 'SELLER_SIDE', 'BUYER_SIDE']).optional().nullable(),
  // The client's payment plan: down payment %, months of instalments, first payment.
  downPaymentPct: z.number().min(0).max(100).optional().nullable(),
  planMonths: z.number().int().min(0).max(240).optional().nullable(),
  planStartAt: z.string().optional().nullable(),
});

/** A price is agreed from here on: what the commission is worked from. */
const AGREED: string[] = ['RESERVED', 'WON'];

/** The broker's usual share, when a broker is picked without one. */
async function brokerShare(brokerId: string | null | undefined, given: number | null | undefined) {
  if (given !== undefined || !brokerId) return given;
  const b = await prisma.broker.findUnique({ where: { id: brokerId }, select: { sharePct: true } });
  return b?.sharePct ?? null;
}

/** How the broker is usually paid, when a broker is picked without saying. */
async function brokerTakesFor(brokerId: string | null | undefined, given: string | null | undefined) {
  if (given !== undefined || !brokerId) return given;
  const b = await prisma.broker.findUnique({ where: { id: brokerId }, select: { takes: true } });
  return b?.takes ?? null;
}

/** The terms fields of a create/update body, as Prisma data. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function termsData(data: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ['sellerPct', 'buyerPct', 'brokerPct', 'paidPct', 'payoutAtPct', 'brokerTakes', 'downPaymentPct', 'planMonths'] as const) {
    if (data[k] !== undefined) out[k] = data[k];
  }
  if (data.planStartAt !== undefined) out.planStartAt = data.planStartAt ? new Date(data.planStartAt) : null;
  if (data.brokerId !== undefined) out.brokerId = data.brokerId || null;
  // No broker: nothing of his stays on the deal.
  if (data.brokerId === null || data.brokerId === '') { out.brokerPct = null; out.brokerTakes = null; }
  if (data.commissionReceivedAt !== undefined) {
    out.commissionReceivedAt = data.commissionReceivedAt ? new Date(data.commissionReceivedAt) : null;
  }
  return out;
}

router.patch(
  '/opportunities/:oid',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const existing = await prisma.leadOpportunity.findUnique({ where: { id: req.params.oid } });
    if (!existing) { sendNotFound(res, 'Opportunity'); return; }

    const data = opportunityUpdateSchema.parse(stripMoneyInput(req, req.body ?? {}));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const patch: Record<string, any> = {};
    if (data.stage) patch.stage = data.stage;
    if (data.viewingAt !== undefined) patch.viewingAt = data.viewingAt ? new Date(data.viewingAt) : null;
    if (data.nextStep !== undefined) patch.nextStep = data.nextStep || null;
    if (data.nextStepAt !== undefined) patch.nextStepAt = data.nextStepAt ? new Date(data.nextStepAt) : null;
    if (data.rejectionReason !== undefined) patch.rejectionReason = data.rejectionReason;
    if (data.feedback !== undefined) patch.feedback = data.feedback;
    // Stamp when the viewing actually happened, so "awaiting feedback" is real.
    if (data.stage === 'VIEWED' && !existing.viewedAt) patch.viewedAt = new Date();

    if (data.soldPrice !== undefined) patch.soldPrice = data.soldPrice;
    if (data.soldCurrency !== undefined) patch.soldCurrency = data.soldCurrency;
    if (data.commissionUsd !== undefined) patch.commissionUsd = data.commissionUsd;
    if (data.externalTitle !== undefined) patch.externalTitle = data.externalTitle;
    if (data.soldUnitRef !== undefined) patch.soldUnitRef = data.soldUnitRef;
    if (data.externalUrl !== undefined) patch.externalUrl = data.externalUrl || null;
    // Date the close, so earnings can be grouped by period. An explicit date
    // always wins — deals are usually entered days after they actually closed.
    if (data.closedAt !== undefined) patch.closedAt = data.closedAt ? new Date(data.closedAt) : null;
    else if (data.stage === 'WON' && !existing.closedAt) patch.closedAt = new Date();
    if (data.stage && data.stage !== 'WON') patch.closedAt = null;

    // Becoming a sale: the property's broker joins a deal that has none, so
    // his cut is counted. Never over a broker on the deal, or an explicit null.
    if (data.stage && AGREED.includes(data.stage) && data.brokerId === undefined && !existing.brokerId) {
      const inherited = await propertyBrokerTerms(existing.buildingId, existing.listingId);
      if (inherited) {
        data.brokerId = inherited.brokerId;
        if (data.brokerTakes === undefined) data.brokerTakes = inherited.brokerTakes;
        if (data.brokerPct === undefined) data.brokerPct = inherited.brokerPct;
      }
    }
    Object.assign(patch, termsData({ ...data, brokerPct: await brokerShare(data.brokerId, data.brokerPct), brokerTakes: await brokerTakesFor(data.brokerId, data.brokerTakes) }));
    // Commission follows the price and the rates, unless a figure was typed in.
    // Only when the price or the rates changed: editing a viewing note must not
    // overwrite a commission somebody typed in before rates existed.
    const termsMoved = (['soldPrice', 'soldCurrency', 'sellerPct', 'buyerPct'] as const).some((k) => data[k] !== undefined);
    Object.assign(patch, await commissionFields({ ...existing, ...patch } as never, data.commissionUsd != null || !termsMoved,
      Boolean(data.stage && AGREED.includes(data.stage) && !AGREED.includes(existing.stage))));
    if (data.commissionUsd != null) patch.commissionUsd = data.commissionUsd;

    const opportunity = await prisma.leadOpportunity.update({ where: { id: req.params.oid }, data: patch });

    // Closing a deal takes the property off the market. Nothing did this
    // before, so an apartment we had sold stayed ACTIVE on the public site.
    if (data.stage === 'WON' && existing.stage !== 'WON') {
      await takeSoldStockOffMarket(opportunity, patch.closedAt ?? existing.closedAt ?? new Date());
    }

    await syncLeadStatus(existing.leadId);
    // Which deal, from where to where — so the client's history reads as moves,
    // not as "updated".
    const [named] = await hydrateOpportunities([opportunity]);
    // A next step on its own is not a move.
    const onlyNextStep = Object.keys(data).every((k) => k === 'nextStep' || k === 'nextStepAt');
    await logAdminAction(onlyNextStep ? 'DEAL_NEXT_STEP' : 'UPDATE_OPPORTUNITY', 'lead', existing.leadId, {
      opportunityId: opportunity.id, title: named?.subject?.title ?? null,
      ...(onlyNextStep
        ? { nextStep: opportunity.nextStep, done: opportunity.nextStep ? null : existing.nextStep }
        : { from: existing.stage, stage: opportunity.stage }),
      ...(data.viewingAt ? { viewingAt: data.viewingAt } : {}),
    }, authReq);
    if (data.stage || data.viewingAt !== undefined) calendarChanged();

    // Return the refreshed lead so the UI can re-render everything at once.
    const lead = await prisma.lead.findUnique({
      where: { id: existing.leadId },
      include: {
        contacts: { orderBy: { contactedAt: 'desc' } },
        opportunities: { orderBy: { updatedAt: 'desc' } },
        properties: { orderBy: { createdAt: 'desc' } },
      },
    });
    sendSuccess(
      res,
      lead ? { ...lead, opportunities: await hydrateOpportunities(lead.opportunities) } : lead,
      'Opportunity updated',
    );
  })
);

// DELETE /opportunities/:oid — remove a shortlist entry entirely
router.delete(
  '/opportunities/:oid',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const existing = await prisma.leadOpportunity.findUnique({ where: { id: req.params.oid } });
    if (!existing) { sendNotFound(res, 'Opportunity'); return; }

    const [named] = await hydrateOpportunities([existing]);
    await prisma.leadOpportunity.delete({ where: { id: req.params.oid } });
    calendarChanged();
    await syncLeadStatus(existing.leadId);
    await logAdminAction('DELETE_OPPORTUNITY', 'lead', existing.leadId, { title: named?.subject?.title ?? null, stage: existing.stage }, authReq);
    sendSuccess(res, { id: req.params.oid }, 'Removed from shortlist');
  })
);

// ── POST /import — bulk-create leads (spreadsheet migration) ──────────────────

router.post(
  '/import',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const rows = z.array(leadSchema).max(500).parse(req.body?.leads ?? []);

    const created = await prisma.$transaction(
      rows.map((row) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        prisma.lead.create({ data: { ...toLeadData(row), createdBy: authReq.user?.id ?? null } as any })
      )
    );

    await logAdminAction('IMPORT_LEADS', 'lead', 'bulk', { count: created.length }, authReq);
    sendCreated(res, { count: created.length }, `${created.length} leads imported`);
  })
);

export default router;

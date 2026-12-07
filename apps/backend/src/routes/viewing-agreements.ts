import express, { type Request, type Response, type Router } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import { prisma } from '@propgroup/db';
import { authenticateToken, requireRole, requireAdmin, requireCrm, logAdminAction, noCache } from '../middleware/auth.js';
import { asyncHandler } from '../utils/errors.js';
import { sendSuccess, sendCreated, sendNotFound, sendError, sendPaginated } from '../utils/response.js';
import { parsePagination, buildPaginationResponse } from '../utils/pagination.js';
import { marketOfCountry } from '../utils/market.js';
import { normalisePhone, findLeadByPhone } from '../services/messaging-intake.service.js';
import { renderViewingAgreementPdf } from '../services/viewing-agreement-pdf.service.js';
import { getAgreementOffice, getLogoPng, getLogoUrl, officeOfRow } from '../services/agreement-branding.service.js';
import {
  VIEWING_TERMS_VERSION,
  VIEWING_PROTECTION_MONTHS,
  VIEWING_FEE_CURRENCIES,
  FEE_PERCENT_MIN,
  FEE_PERCENT_MAX,
  FEE_AMOUNT_MAX,
  DEFAULT_VIEWING_FEE,
  parseViewingFee,
  feeLabel,
  viewingTermsSections,
  renderViewingTerms,
  type ViewingFee,
} from '../config/viewing-terms.js';
import type { AuthenticatedRequest } from '../types/index.js';

/**
 * Viewing agreements: the client signs PropGroup's showing rules on the
 * agent's phone or tablet before a viewing. See `config/viewing-terms.ts`.
 *
 * Anyone who shows properties may create one (agents included); only an admin
 * may void or delete one. Void keeps the record (the usual choice once a copy
 * has been sent); delete removes it from the database, for test runs and
 * agreements signed by mistake. Only `/public/:token` is open: it shows a client
 * the agreement their agent sent them and takes their signature. A signature
 * never leaves the staff API.
 */
const router: Router = express.Router();

const requireStaff = requireRole('AGENT', 'CRM_MANAGER', 'ADMIN', 'SUPER_ADMIN');

router.use(noCache);

// A drawn signature is a few tens of KB; anything near this is not a signature.
const MAX_SIGNATURE_CHARS = 600_000;

const optionalText = (max: number) => z.string().trim().max(max).optional().nullable();

// What the agent fills in. Sent with the signature when the client signs in
// person, or stored on a ViewingAgreementRequest when the link is sent instead.
const detailsSchema = z.object({
  // The client: an existing CRM client (leadId), or typed in. `createLead`
  // adds a typed-in client to the CRM; off, they exist only on the agreement.
  leadId: optionalText(60),
  createLead: z.boolean().default(false),
  clientName: z.string().trim().min(2, 'Client name is required').max(200),
  clientPhone: optionalText(40),
  clientEmail: z.string().trim().email('Invalid email').max(200).optional().nullable().or(z.literal('')),
  clientIdNumber: optionalText(80),

  buildingIds: z.array(z.string().trim().max(60)).max(20).default([]),
  propertyNote: optionalText(1000),
  viewingAt: z.coerce.date().optional(),
  notes: optionalText(2000),

  feeType: z.enum(['PERCENT', 'FIXED']).default('PERCENT'),
  feeValue: z.coerce.number().optional(),
  feeCurrency: z.enum(VIEWING_FEE_CURRENCIES).optional(),
});
type AgreementDetails = z.infer<typeof detailsSchema>;

// What the client adds: they read this version, ticked, and signed.
const signingSchema = z.object({
  termsVersion: z.string(),
  acceptedTerms: z.literal(true, { errorMap: () => ({ message: 'The client must accept the terms' }) }),
  noPriorIntroduction: z.boolean().default(true),
  priorIntroductionNote: optionalText(500),
  signatureData: z
    .string()
    .startsWith('data:image/png;base64,', 'Signature must be a PNG')
    .max(MAX_SIGNATURE_CHARS, 'Signature image is too large'),
});
type AgreementSigning = z.infer<typeof signingSchema>;

const createSchema = detailsSchema.merge(signingSchema);

/** A refusal the route turns into an HTTP answer. */
class AgreementError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** The agent behind an agreement: who held the tablet, or who sent the link. */
interface AgreementAgent { id: string; name: string; role: string }

/** VA-20261123-7K3Q — short enough to read out, unique enough not to collide. */
function newRef(): string {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(4);
  const tail = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
  return `VA-${ymd}-${tail}`;
}

/** SHA-256 over everything the client agreed to, signature included. */
function hashAgreement(fields: Record<string, unknown>): string {
  return crypto.createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

/** The fee as stored on a row, back into its typed form. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function feeOfRow(row: any): ViewingFee {
  if (row.feeType === 'FIXED' && row.feeAmount != null) {
    return { type: 'FIXED', amount: Number(row.feeAmount), currency: row.feeCurrency || 'USD' };
  }
  const fallback = DEFAULT_VIEWING_FEE.type === 'PERCENT' ? DEFAULT_VIEWING_FEE.percent : 2.5;
  return { type: 'PERCENT', percent: row.feePercent != null ? Number(row.feePercent) : fallback };
}

const FEE_ERROR = `The fee must be between ${FEE_PERCENT_MIN}% and ${FEE_PERCENT_MAX}%, or a fixed amount up to ${FEE_AMOUNT_MAX.toLocaleString('en-US')}.`;

// ── GET /terms — the terms for the fee being offered ─────────────────────────
// ?feeType=PERCENT|FIXED&feeValue=3&feeCurrency=USD. No fee → the 2.5% default.
router.get(
  '/terms',
  authenticateToken,
  requireStaff,
  asyncHandler(async (req: Request, res: Response) => {
    const fee = parseViewingFee(req.query as Record<string, unknown>);
    if (!fee) {
      sendError(res, 400, FEE_ERROR);
      return;
    }
    sendSuccess(res, {
      version: VIEWING_TERMS_VERSION,
      fee,
      feeLabel: feeLabel(fee),
      defaultFee: DEFAULT_VIEWING_FEE,
      currencies: VIEWING_FEE_CURRENCIES,
      protectionMonths: VIEWING_PROTECTION_MONTHS,
      sections: viewingTermsSections(fee),
      branding: { logoUrl: await getLogoUrl(), office: await getAgreementOffice() },
    });
  })
);

// ── GET /clients — quick CRM client lookup for the form ──────────────────────
// Same audience as the CRM itself; a narrow projection, not the pipeline row.
router.get(
  '/clients',
  authenticateToken,
  requireCrm,
  asyncHandler(async (req: Request, res: Response) => {
    const q = String(req.query.search || '').trim();
    if (q.length < 2) {
      sendSuccess(res, []);
      return;
    }
    const digits = q.replace(/\D/g, '');
    const rows = await prisma.lead.findMany({
      where: {
        OR: [
          { name: { contains: q, mode: 'insensitive' } },
          { email: { contains: q, mode: 'insensitive' } },
          { phone: { contains: q } },
          { whatsapp: { contains: q } },
          ...(digits.length >= 4 ? [{ phone: { contains: digits } }, { whatsapp: { contains: digits } }] : []),
        ],
      },
      orderBy: { updatedAt: 'desc' },
      take: 10,
      select: { id: true, name: true, phone: true, whatsapp: true, email: true, market: true, status: true },
    });
    sendSuccess(res, rows);
  })
);

// ── GET / — list (no signature images, they're heavy) ────────────────────────
router.get(
  '/',
  authenticateToken,
  requireStaff,
  asyncHandler(async (req: Request, res: Response) => {
    const { page, limit, skip } = parsePagination(req.query as Record<string, string>);
    const { search, leadId, buildingId, status } = req.query as Record<string, string | undefined>;
    const user = (req as AuthenticatedRequest).user;

    const where: Record<string, unknown> = {};
    // An agent sees the agreements they collected; the office sees all.
    if (user.role === 'AGENT') where.agentId = user.id;
    if (leadId) where.leadId = leadId;
    if (buildingId) where.buildingIds = { has: buildingId };
    if (status === 'SIGNED' || status === 'VOID') where.status = status;
    if (search) {
      where.OR = [
        { ref: { contains: search, mode: 'insensitive' } },
        { clientName: { contains: search, mode: 'insensitive' } },
        { clientPhone: { contains: search, mode: 'insensitive' } },
        { clientEmail: { contains: search, mode: 'insensitive' } },
        { propertyNote: { contains: search, mode: 'insensitive' } },
        { agentName: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [rows, total] = await Promise.all([
      prisma.viewingAgreement.findMany({
        where,
        orderBy: { signedAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          ref: true,
          status: true,
          clientName: true,
          clientPhone: true,
          leadId: true,
          properties: true,
          propertyNote: true,
          viewingAt: true,
          signedAt: true,
          agentName: true,
          feeType: true,
          feePercent: true,
          feeAmount: true,
          feeCurrency: true,
        },
      }),
      prisma.viewingAgreement.count({ where }),
    ]);

    sendPaginated(res, rows.map((r) => ({ ...r, feeLabel: feeLabel(feeOfRow(r)) })), buildPaginationResponse(page, limit, total));
  })
);

/** One agreement the caller may see, or null. Agents see only their own. */
async function findVisible(req: Request) {
  const user = (req as AuthenticatedRequest).user;
  const row = await prisma.viewingAgreement.findFirst({
    where: { OR: [{ id: req.params.id }, { ref: req.params.id }] },
    include: { lead: { select: { id: true, name: true } } },
  });
  if (!row || (user.role === 'AGENT' && row.agentId !== user.id)) return null;
  return row;
}

// ── GET /:id/pdf — the signed copy to send the client ────────────────────────
// ?tz=Asia/Tbilisi renders dates in the downloading device's time zone.
router.get(
  '/:id/pdf',
  authenticateToken,
  requireStaff,
  asyncHandler(async (req: Request, res: Response) => {
    const row = await findVisible(req);
    if (!row) {
      sendNotFound(res, 'Viewing agreement');
      return;
    }
    const [logoPng, currentOffice] = await Promise.all([getLogoPng(), getAgreementOffice()]);
    const pdf = await renderViewingAgreementPdf(
      {
        ...row,
        office: officeOfRow(row.office) ?? currentOffice,
        logoPng,
        properties: (row.properties as Array<{ ref: string | null; title: string; city: string | null }>) ?? [],
        feeLabel: feeLabel(feeOfRow(row)),
      },
      String(req.query.tz || 'UTC'),
    );
    const name = `PropGroup-viewing-agreement-${row.ref}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${name}"`);
    res.setHeader('Content-Length', String(pdf.byteLength));
    res.end(Buffer.from(pdf));
  })
);


/** Check the fee and the properties; snapshot them as the client will read them. */
async function checkDetails(details: AgreementDetails) {
  const fee = parseViewingFee({ feeType: details.feeType, feeValue: details.feeValue, feeCurrency: details.feeCurrency });
  if (!fee) throw new AgreementError(400, FEE_ERROR);

  const buildingIds = Array.from(new Set(details.buildingIds));
  if (buildingIds.length === 0 && !details.propertyNote) throw new AgreementError(400, 'Add at least one property being shown');

  const buildings = buildingIds.length
    ? await prisma.building.findMany({
        where: { id: { in: buildingIds } },
        select: { id: true, ref: true, title: true, city: true, neighborhood: true, country: true },
      })
    : [];
  if (buildings.length !== buildingIds.length) throw new AgreementError(400, 'One of the properties no longer exists');
  // Keep the order the agent picked them in.
  const properties = buildingIds.map((id) => {
    const b = buildings.find((x) => x.id === id)!;
    return { buildingId: b.id, ref: b.ref, title: b.title, city: b.neighborhood || b.city, country: b.country };
  });
  return { fee, buildingIds, properties };
}

/**
 * Sign: in person (POST /) or from the link (POST /public/:token/sign). One
 * path, so an agreement signed remotely is the same record, with the same
 * evidence, as one signed on the agent's tablet.
 */
async function signAgreement(
  details: AgreementDetails,
  signing: AgreementSigning,
  agent: AgreementAgent,
  req: Request,
  via: 'in-person' | 'link',
) {
  // The client read one version on screen; if the server moved on meanwhile,
  // they must see the new text before signing it.
  if (signing.termsVersion !== VIEWING_TERMS_VERSION) {
    throw new AgreementError(409, 'The terms were updated. Reload the page to read the current version before signing.');
  }
  const { fee, buildingIds, properties } = await checkDetails(details);

  // ── Who the client is in the CRM ──
  // 1. picked from the CRM; 2. a typed-in phone that already belongs to a
  // client (never create a duplicate of someone we know); 3. a new client,
  // if the agent asked for one; 4. otherwise the agreement stands alone.
  let leadId: string | null = null;
  let leadCreated = false;
  if (details.leadId) {
    const lead = await prisma.lead.findUnique({ where: { id: details.leadId }, select: { id: true } });
    if (lead) leadId = lead.id;
    else if (via === 'in-person') throw new AgreementError(400, 'That CRM client no longer exists — pick them again or add them as new');
  }
  if (!leadId && details.clientPhone) {
    const digits = normalisePhone(details.clientPhone);
    if (digits) leadId = (await findLeadByPhone(digits))?.id ?? null;
  }
  // The audit log needs a user on the request; from the link, that is the agent who sent it.
  const asAgent = via === 'link'
    ? Object.assign(Object.create(req), { user: { id: agent.id, role: agent.role } }) as Request
    : req;
  const canCreateLead = ['CRM_MANAGER', 'ADMIN', 'SUPER_ADMIN'].includes(agent.role);
  if (!leadId && details.createLead && canCreateLead) {
    const lead = await prisma.lead.create({
      data: {
        name: details.clientName,
        phone: details.clientPhone || null,
        email: details.clientEmail || null,
        market: marketOfCountry(properties[0]?.country ?? 'LEBANON'),
        type: 'BUYER',
        intents: ['BUYER'],
        source: 'WALK_IN',
        createdBy: agent.id,
        assignees: [agent.id],
      },
      select: { id: true, name: true, market: true },
    });
    leadId = lead.id;
    leadCreated = true;
    await logAdminAction('CREATE_LEAD', 'lead', lead.id, { name: lead.name, market: lead.market, via: 'viewing-agreement' }, asAgent);
  }

  const termsText = renderViewingTerms(fee, VIEWING_PROTECTION_MONTHS);
  const signedAt = new Date();
  const viewingAt = details.viewingAt ?? signedAt;
  const priorIntroductionNote = signing.noPriorIntroduction ? null : signing.priorIntroductionNote || null;

  // The office as the client sees it on the form, kept with what they signed.
  const office = await getAgreementOffice();
  const snapshot = {
    clientName: details.clientName,
    clientPhone: details.clientPhone || null,
    clientEmail: details.clientEmail || null,
    clientIdNumber: details.clientIdNumber || null,
    properties,
    propertyNote: details.propertyNote || null,
    viewingAt: viewingAt.toISOString(),
    termsVersion: VIEWING_TERMS_VERSION,
    termsText,
    fee,
    protectionMonths: VIEWING_PROTECTION_MONTHS,
    noPriorIntroduction: signing.noPriorIntroduction,
    priorIntroductionNote,
    signedAt: signedAt.toISOString(),
    agentId: agent.id,
    signedVia: via,
    signatureSha256: crypto.createHash('sha256').update(signing.signatureData).digest('hex'),
    office,
  };

  // A ref collision is ~1 in a million per day; retry rather than fail.
  let created = null;
  for (let attempt = 0; attempt < 3 && !created; attempt++) {
    try {
      created = await prisma.viewingAgreement.create({
        data: {
          ref: newRef(),
          clientName: snapshot.clientName,
          clientPhone: snapshot.clientPhone,
          clientEmail: snapshot.clientEmail,
          clientIdNumber: snapshot.clientIdNumber,
          leadId,
          properties,
          buildingIds,
          propertyNote: snapshot.propertyNote,
          viewingAt,
          termsVersion: VIEWING_TERMS_VERSION,
          termsText,
          feeType: fee.type,
          feePercent: fee.type === 'PERCENT' ? fee.percent : null,
          feeAmount: fee.type === 'FIXED' ? fee.amount : null,
          feeCurrency: fee.type === 'FIXED' ? fee.currency : null,
          protectionMonths: VIEWING_PROTECTION_MONTHS,
          noPriorIntroduction: signing.noPriorIntroduction,
          priorIntroductionNote,
          signatureData: signing.signatureData,
          signedAt,
          signedIp: req.ip || null,
          signedUserAgent: req.get('User-Agent')?.slice(0, 500) || null,
          documentHash: hashAgreement(snapshot),
          office: { ...office },
          agentId: agent.id,
          agentName: agent.name,
          notes: [details.notes, via === 'link' ? 'Signed by the client from a link, on their own device.' : null].filter(Boolean).join('\n') || null,
        },
        select: { id: true, ref: true, leadId: true, signedAt: true },
      });
    } catch (err: unknown) {
      if ((err as { code?: string }).code !== 'P2002' || attempt === 2) throw err;
    }
  }

  // On the client's history, where the team looks first.
  if (leadId) {
    const shown = [...properties.map((p) => p.ref || p.title), ...(snapshot.propertyNote ? [snapshot.propertyNote] : [])].join(', ');
    try {
      await prisma.$transaction([
        prisma.leadContact.create({
          data: {
            leadId,
            channel: 'VIEWING',
            body: `Signed viewing agreement ${created!.ref}${via === 'link' ? ' from a link' : ''} (fee ${feeLabel(fee)}) — ${shown}`,
            contactedAt: via === 'link' ? signedAt : viewingAt,
            createdBy: agent.id,
          },
        }),
        prisma.lead.update({ where: { id: leadId }, data: { lastContactAt: signedAt } }),
      ]);
    } catch {
      // The agreement is signed and stored; a missing history line is not
      // worth failing the client's signature over.
    }
  }

  await logAdminAction('VIEWING_AGREEMENT_SIGNED', 'ViewingAgreement', created!.id, { ref: created!.ref, leadId, leadCreated, buildingIds, fee, via }, asAgent);
  return { ...created!, leadCreated };
}

function agentOf(req: Request): AgreementAgent {
  const user = (req as AuthenticatedRequest).user;
  return { id: user.id, role: user.role, name: [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email };
}

// ── POST / — sign, in person ─────────────────────────────────────────────────
router.post(
  '/',
  authenticateToken,
  requireStaff,
  asyncHandler(async (req: Request, res: Response) => {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) {
      sendError(res, 400, parsed.error.issues[0]?.message || 'Invalid agreement', parsed.error.issues);
      return;
    }
    try {
      const signed = await signAgreement(parsed.data, parsed.data, agentOf(req), req, 'in-person');
      sendCreated(res, signed, 'Agreement signed');
    } catch (err) {
      if (err instanceof AgreementError) { sendError(res, err.status, err.message); return; }
      throw err;
    }
  })
);

// ══ Signing from a link ══════════════════════════════════════════════════════
//
// The agent fills the form and, instead of handing over the tablet, sends the
// client a link (/sign/<token> on the website). The client reads the terms in
// Arabic and English and signs on their own phone. Nothing is signed until
// they do; the request just holds the agent's form.

const REQUEST_DAYS = 14;

// ── POST /requests — make a link (staff) ─────────────────────────────────────
router.post(
  '/requests',
  authenticateToken,
  requireStaff,
  asyncHandler(async (req: Request, res: Response) => {
    const parsed = detailsSchema.safeParse(req.body);
    if (!parsed.success) {
      sendError(res, 400, parsed.error.issues[0]?.message || 'Invalid agreement', parsed.error.issues);
      return;
    }
    try {
      await checkDetails(parsed.data);
    } catch (err) {
      if (err instanceof AgreementError) { sendError(res, err.status, err.message); return; }
      throw err;
    }
    const agent = agentOf(req);
    const row = await prisma.viewingAgreementRequest.create({
      data: {
        token: crypto.randomBytes(32).toString('base64url'),
        details: JSON.parse(JSON.stringify(parsed.data)),
        clientName: parsed.data.clientName,
        agentId: agent.id,
        agentName: agent.name,
        agentRole: agent.role,
        expiresAt: new Date(Date.now() + REQUEST_DAYS * 24 * 3600 * 1000),
      },
      select: { id: true, token: true, clientName: true, expiresAt: true, createdAt: true },
    });
    await logAdminAction('VIEWING_AGREEMENT_LINK_CREATED', 'ViewingAgreementRequest', row.id, { clientName: row.clientName }, req);
    sendCreated(res, row, 'Link ready');
  })
);

// ── GET /requests — links still waiting for a signature (staff) ──────────────
router.get(
  '/requests',
  authenticateToken,
  requireStaff,
  asyncHandler(async (req: Request, res: Response) => {
    // An agent sees the links they made, as with signed agreements: each row
    // carries its token, and a token is enough to sign.
    const user = (req as AuthenticatedRequest).user;
    const rows = await prisma.viewingAgreementRequest.findMany({
      where: { status: 'PENDING', expiresAt: { gt: new Date() }, ...(user.role === 'AGENT' ? { agentId: user.id } : {}) },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { id: true, token: true, clientName: true, agentName: true, details: true, openedAt: true, expiresAt: true, createdAt: true },
    });
    sendSuccess(res, rows.map(({ details, ...r }) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const d = details as any;
      return { ...r, clientPhone: d?.clientPhone ?? null };
    }));
  })
);

// ── POST /requests/:id/cancel — the link stops working (staff) ───────────────
router.post(
  '/requests/:id/cancel',
  authenticateToken,
  requireStaff,
  asyncHandler(async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user;
    const { count } = await prisma.viewingAgreementRequest.updateMany({
      where: { id: req.params.id, status: 'PENDING', ...(user.role === 'AGENT' ? { agentId: user.id } : {}) },
      data: { status: 'CANCELLED', cancelledAt: new Date() },
    });
    if (!count) { sendError(res, 409, 'This link was already signed or cancelled'); return; }
    await logAdminAction('VIEWING_AGREEMENT_LINK_CANCELLED', 'ViewingAgreementRequest', req.params.id, {}, req);
    sendSuccess(res, { id: req.params.id, cancelled: true });
  })
);

/** The request behind a link, if it can still be signed; else why not. */
type OpenedRequest =
  | { row: NonNullable<Awaited<ReturnType<typeof prisma.viewingAgreementRequest.findUnique>>>; error?: undefined; signed?: undefined }
  | { error: string; signed?: boolean; row?: undefined };
async function openRequest(token: string | undefined): Promise<OpenedRequest> {
  if (!token || token.length > 100) return { error: 'This link is not valid.' };
  const row = await prisma.viewingAgreementRequest.findUnique({ where: { token } });
  if (!row) return { error: 'This link is not valid.' };
  if (row.status === 'SIGNED') return { error: 'This agreement has already been signed. Thank you.', signed: true };
  if (row.status === 'CANCELLED') return { error: 'This link was cancelled. Ask your agent for a new one.' };
  if (row.expiresAt < new Date()) return { error: 'This link has expired. Ask your agent for a new one.' };
  return { row };
}

// ── GET /public/:token — what the client reads (no login) ────────────────────
router.get(
  '/public/:token',
  asyncHandler(async (req: Request, res: Response) => {
    const found = await openRequest(req.params.token);
    if (found.error !== undefined) { sendError(res, found.signed ? 410 : 404, found.error); return; }
    const details = detailsSchema.parse(found.row.details);
    let checked;
    try {
      checked = await checkDetails(details);
    } catch (err) {
      if (err instanceof AgreementError) { sendError(res, 409, 'This agreement needs updating. Ask your agent for a new link.'); return; }
      throw err;
    }
    if (!found.row.openedAt) {
      await prisma.viewingAgreementRequest.update({ where: { id: found.row.id }, data: { openedAt: new Date() } }).catch(() => {});
    }
    // Only what the client needs to read: no internal notes, no CRM ids.
    sendSuccess(res, {
      clientName: details.clientName,
      properties: checked.properties.map(({ ref, title, city }) => ({ ref, title, city })),
      propertyNote: details.propertyNote || null,
      viewingAt: details.viewingAt ?? null,
      agentName: found.row.agentName,
      version: VIEWING_TERMS_VERSION,
      fee: checked.fee,
      feeLabel: feeLabel(checked.fee),
      protectionMonths: VIEWING_PROTECTION_MONTHS,
      sections: viewingTermsSections(checked.fee),
      branding: { logoUrl: await getLogoUrl(), office: await getAgreementOffice() },
      expiresAt: found.row.expiresAt,
    });
  })
);

// ── POST /public/:token/sign — the client signs (no login) ───────────────────
router.post(
  '/public/:token/sign',
  asyncHandler(async (req: Request, res: Response) => {
    const parsed = signingSchema.safeParse(req.body);
    if (!parsed.success) {
      sendError(res, 400, parsed.error.issues[0]?.message || 'Please sign and tick the box', parsed.error.issues);
      return;
    }
    const found = await openRequest(req.params.token);
    if (found.error !== undefined) { sendError(res, found.signed ? 410 : 404, found.error); return; }
    const row = found.row;

    // Claim it first, so two taps (or two devices) cannot sign it twice.
    const { count } = await prisma.viewingAgreementRequest.updateMany({
      where: { id: row.id, status: 'PENDING' },
      data: { status: 'SIGNED' },
    });
    if (!count) { sendError(res, 410, 'This agreement has already been signed. Thank you.'); return; }

    try {
      const agent: AgreementAgent = { id: row.agentId ?? 'unknown', name: row.agentName ?? 'PropGroup', role: row.agentRole ?? 'AGENT' };
      const signed = await signAgreement(detailsSchema.parse(row.details), parsed.data, agent, req, 'link');
      await prisma.viewingAgreementRequest.update({ where: { id: row.id }, data: { agreementId: signed.id } });
      sendCreated(res, { ref: signed.ref, signedAt: signed.signedAt }, 'Agreement signed');
    } catch (err) {
      // Nothing was signed: let them try again.
      await prisma.viewingAgreementRequest.update({ where: { id: row.id }, data: { status: 'PENDING' } }).catch(() => {});
      if (err instanceof AgreementError) { sendError(res, err.status, err.message); return; }
      throw err;
    }
  })
);

// ── GET /:id — full record, signature included ───────────────────────────────
router.get(
  '/:id',
  authenticateToken,
  requireStaff,
  asyncHandler(async (req: Request, res: Response) => {
    const row = await findVisible(req);
    if (!row) {
      sendNotFound(res, 'Viewing agreement');
      return;
    }
    sendSuccess(res, {
      ...row,
      feeLabel: feeLabel(feeOfRow(row)),
      office: officeOfRow(row.office) ?? (await getAgreementOffice()),
      logoUrl: await getLogoUrl(),
    });
  })
);

// ── POST /:id/void — admin only; the record stays, marked void ───────────────
router.post(
  '/:id/void',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const reason = String(req.body?.reason || '').trim().slice(0, 500);
    if (!reason) {
      sendError(res, 400, 'Give a reason for voiding');
      return;
    }
    const row = await prisma.viewingAgreement.findUnique({ where: { id: req.params.id }, select: { id: true, status: true } });
    if (!row) {
      sendNotFound(res, 'Viewing agreement');
      return;
    }
    if (row.status === 'VOID') {
      sendError(res, 409, 'This agreement is already void');
      return;
    }
    const user = (req as AuthenticatedRequest).user;
    const updated = await prisma.viewingAgreement.update({
      where: { id: row.id },
      data: { status: 'VOID', voidedAt: new Date(), voidedBy: user.id, voidReason: reason },
      select: { id: true, status: true, voidedAt: true, voidReason: true },
    });
    await logAdminAction('VIEWING_AGREEMENT_VOIDED', 'ViewingAgreement', row.id, { reason }, req);
    sendSuccess(res, updated);
  })
);

// ── DELETE /:id — admin only; removes the row for good ───────────────────────
// The audit log keeps who deleted what (ref, client, fee) — never the signature.
router.delete(
  '/:id',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const row = await prisma.viewingAgreement.findUnique({
      where: { id: req.params.id },
      select: { id: true, ref: true, status: true, clientName: true, leadId: true, signedAt: true, agentName: true, feeType: true, feePercent: true, feeAmount: true, feeCurrency: true },
    });
    if (!row) {
      sendNotFound(res, 'Viewing agreement');
      return;
    }
    await prisma.viewingAgreement.delete({ where: { id: row.id } });
    await logAdminAction(
      'VIEWING_AGREEMENT_DELETED',
      'ViewingAgreement',
      row.id,
      { ref: row.ref, status: row.status, clientName: row.clientName, leadId: row.leadId, signedAt: row.signedAt, agentName: row.agentName, fee: feeLabel(feeOfRow(row)) },
      req,
    );
    sendSuccess(res, { id: row.id, ref: row.ref, deleted: true });
  })
);

export default router;

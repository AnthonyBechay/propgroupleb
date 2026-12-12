import express, { type Request, type Response, type Router } from 'express';
import { prisma } from '@propgroup/db';
import { describeCallTime } from '../services/call-booking.service.js';
import { authenticateToken, logAdminAction, requireCrm } from '../middleware/auth.js';
import { asyncHandler } from '../utils/errors.js';
import { sendNotFound, sendSuccess } from '../utils/response.js';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../types/index.js';
import { getChatAiSettings } from '../services/ai-settings.service.js';
import { autoReplyEnabled } from '../services/auto-reply.service.js';
import { calendarChanged } from '../services/google-calendar.service.js';
import { markWebsiteItemsHandled } from '../services/website-items.service.js';

// ─────────────────────────────────────────────────────────────────────────────
// The front of the pipeline: people, before there is a deal. Each column
// answers one question — who owes the next message?
//
//   To answer   — a PERSON owes them: the assistant handed over (and promised a
//                 colleague), they wrote and the assistant is not handling it,
//                 a lead form nobody has called, or a "ping later" that is due
//   Assistant   — the assistant is handling the conversation
//   With you    — the team is talking to them and the ball is in their court
//   On hold     — someone is checking something for them, or they are parked
//                 until something happens. Only a person puts them here.
//   Gone quiet  — only when someone moves them there. Silence alone never
//                 does it: a quiet chat is often a client the team is phoning.
//                 Where "noise" (never answered) and "ping later" are decided
//   Ping later  — snoozed until a date, then back in "To answer"
//
// There used to be a "New" column for "nobody has answered yet". The assistant
// answers in seconds, and anyone waiting ten minutes went to "With you", so New
// was empty all day. The real question — is a person needed? — is To answer.
//
// Silence longer than DROP_MS leaves the board by itself (the client list keeps
// them); a message from them brings them straight back.
//
// Property deals start at "Viewing / meeting booked" and come from /deals.
// ─────────────────────────────────────────────────────────────────────────────

const router: Router = express.Router();

router.use(authenticateToken, requireCrm);

/** Deal stages that put a client on the property side of the board instead. */
const ADVANCED = ['VIEWING_BOOKED', 'VIEWED', 'INTERESTED', 'OFFER_MADE', 'RESERVED'];
/** Properties sent or picked, but nothing booked. */
const SHORTLISTED = ['SUGGESTED', 'SHARED'];
/** Unanswered for this long and the assistant has not picked it up: a person is needed. */
const WAITING_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Silent this long: the card says so, but it stays where it is. */
const QUIET_MS = 3 * DAY_MS;
/** Silent this long and nothing planned: off the board (still in the client list). */
const DROP_MS = 30 * DAY_MS;
/** An inbound lead with no conversation drops off the front of the board after this. */
const FRESH_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * Where a lead came in by itself — the only kind that belongs in "New" without
 * a conversation. A client the team typed in, imported, or met by phone has
 * already been spoken to; it lives in the client list, not at the front of a
 * board about who is reaching out.
 */
const INBOUND_SOURCES = ['FACEBOOK_AD', 'INQUIRY', 'WHATSAPP', 'FAVORITE'];
/** Selling or renting out: someone to list, not someone to show property to. */
const SUPPLY = ['SELLER', 'LANDLORD'];

/** What a hold is about. Anything unknown (an old row) reads as a check. */
const HOLD_KINDS = ['CHECKING', 'SENDING', 'PARKED'] as const;
const holdKindOf = (kind: string | null) => HOLD_KINDS.find((k) => k === kind) ?? 'CHECKING';

type Bucket = 'TO_ANSWER' | 'ASSISTANT' | 'WITH_YOU' | 'ON_HOLD' | 'QUIET' | 'PING_LATER';

/**
 * Every open client who has not reached a viewing yet, each sorted into the
 * column that says who owes the next message. One calculation for the board
 * and for Sort, so the two can never disagree about who is waiting.
 */
async function loadPipeline(market: unknown) {
    const now = Date.now();

    const leads = await prisma.lead.findMany({
      where: {
        status: { notIn: ['WON', 'LOST', 'ARCHIVED'] },
        ...(market === 'LEBANON' || market === 'INTERNATIONAL' ? { market } : {}),
        // With a viewing booked or later they are on the Deals page — unless the
        // team also put them on hold or planned to come back to them.
        AND: [{
          OR: [
            { opportunities: { none: { stage: { in: ADVANCED as never } } } },
            { holdAt: { not: null } },
            { nextContactAt: { gt: new Date(now) } },
          ],
        }],
        // Someone in a live conversation, or a lead that came in on its own in
        // the last month (an ad form, a website enquiry). Everybody else is in
        // the client list.
        OR: [
          { conversations: { some: { archivedAt: null } } },
          { source: { in: INBOUND_SOURCES as never }, createdAt: { gte: new Date(now - FRESH_MS) } },
          // A ping that came due this month — set by the team, or by a website
          // form from someone we already knew (website-intake.service.ts).
          { nextContactAt: { gte: new Date(now - FRESH_MS), lte: new Date(now) } },
          // Put on hold or planned for later by the team: someone to come back
          // to, chat or no chat — the Following up page lists them all.
          { holdAt: { not: null } },
          { nextContactAt: { gt: new Date(now) } },
        ],
      },
      select: {
        id: true, name: true, phone: true, whatsapp: true, market: true, type: true, intents: true, isInvestor: true, source: true,
        adLabel: true, adId: true, askingFor: true, budgetMax: true, lastContactAt: true, createdAt: true,
        nextContactAt: true, nextContactNote: true, nextContactKind: true, nextContactBy: true, snoozedAt: true, quietAt: true,
        flaggedAt: true, flagNote: true, flaggedBy: true,
        holdAt: true, holdKind: true, holdNote: true, assignees: true,
        opportunities: { select: { stage: true } },
        conversations: {
          where: { archivedAt: null },
          orderBy: { lastMessageAt: 'desc' },
          take: 1,
          select: {
            id: true, channel: true, lastMessageAt: true, lastPreview: true, unreadCount: true,
            aiPaused: true, aiPausedReason: true, aiAlways: true, adId: true,
            suggestions: { where: { status: 'PENDING' }, select: { id: true } },
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
      take: 500,
    });

    // Who spoke last on each thread, and when it actually arrived.
    const ids = leads.flatMap((l) => l.conversations.map((c) => c.id));
    const [lastOut, lastIn] = ids.length
      ? await Promise.all([
          prisma.chatMessage.findMany({
            where: { conversationId: { in: ids }, direction: 'OUT' },
            distinct: ['conversationId'],
            orderBy: { createdAt: 'desc' },
            select: { conversationId: true, origin: true, createdAt: true },
          }),
          prisma.chatMessage.findMany({
            where: { conversationId: { in: ids }, direction: 'IN' },
            distinct: ['conversationId'],
            orderBy: { createdAt: 'desc' },
            select: { conversationId: true, createdAt: true },
          }),
        ])
      : [[], []];
    const outOf = new Map(lastOut.map((m) => [m.conversationId, m]));
    const inOf = new Map(lastIn.map((m) => [m.conversationId, m]));

    // A seller or landlord with no buyer side is not someone to book a viewing
    // for — unless they are actually writing to us.
    const relevant = leads.filter(
      (l) => l.conversations.length > 0 || l.holdAt || (l.nextContactAt && l.nextContactAt.getTime() > now) || !(l.intents.length ? l.intents : [l.type]).every((t) => SUPPLY.includes(t))
    );

    // Whether the assistant answers at all, and how it treats a team reply —
    // a waiting client it will not answer needs a person now, not in ten minutes.
    const settings = await getChatAiSettings();
    const assistantOn = autoReplyEnabled() && settings.enabled;

    const clients = relevant.map((l) => {
      const chat = l.conversations[0] ?? null;
      const out = chat ? outOf.get(chat.id) : undefined;
      const inbound = chat ? inOf.get(chat.id) : undefined;
      // A message already there when someone put them on hold is what they are
      // on hold about; only a newer one needs answering.
      const waitingSince =
        inbound && (!out || inbound.createdAt > out.createdAt) &&
        !(l.holdAt && inbound.createdAt.getTime() <= l.holdAt.getTime())
          ? inbound.createdAt : null;
      const waited = waitingSince ? now - waitingSince.getTime() : 0;

      // Who spoke last: the client, the assistant, or one of us.
      const lastFrom: 'client' | 'assistant' | 'team' | null = waitingSince
        ? 'client'
        : out
          ? out.origin === 'AI' ? 'assistant' : 'team'
          : null;
      // The latest of the chat and any contact logged by hand — a phone call
      // counts as much as a message.
      const touched = [chat?.lastMessageAt, l.lastContactAt].filter((d): d is Date => Boolean(d));
      const lastActivity = touched.length ? new Date(Math.max(...touched.map((d) => d.getTime()))) : l.createdAt;
      const silentFor = now - new Date(lastActivity).getTime();
      const pingAt = l.nextContactAt;

      // Would the assistant answer this client's message by itself?
      const teamRecently = out && out.origin !== 'AI' && now - out.createdAt.getTime() < DAY_MS;
      const fromAd = Boolean(chat?.adId || l.adId || l.source === 'FACEBOOK_AD');
      const assistantAnswers =
        assistantOn && chat && !chat.aiPaused && (settings.audience === 'all' || fromAd || chat.aiAlways) &&
        (!teamRecently || chat.aiAlways || settings.handover === 'always');

      // A snooze someone chose wins over "they wrote last" — that was exactly the
      // case being snoozed (Shadi went straight back to To answer). Only a
      // message that arrives after the snooze wakes it early.
      const snoozed = Boolean(
        pingAt && pingAt.getTime() > now &&
        (!waitingSince || (l.snoozedAt && waitingSince.getTime() <= l.snoozedAt.getTime()))
      );

      let bucket: Bucket;
      let reason: string | null = null;
      const callLabel = l.nextContactKind === 'CALL' && pingAt ? `Free call ${describeCallTime(pingAt)}` : null;
      if (snoozed) {
        bucket = 'PING_LATER';
        reason = callLabel ?? l.nextContactNote;
      } else if (waitingSince) {
        // They wrote and nobody has answered.
        if (assistantAnswers && waited < WAITING_MS) bucket = 'ASSISTANT';
        else {
          bucket = 'TO_ANSWER';
          reason = pingAt && pingAt.getTime() > now
            ? 'They wrote while snoozed'
            : l.holdAt
              ? `They wrote while on hold${l.holdNote ? `: ${l.holdNote}` : ''}`
            : chat?.aiPaused
              ? `Handed over: ${chat.aiPausedReason ?? 'the assistant passed this to you'}`
              : teamRecently ? 'They replied to you' : 'Waiting for a reply';
        }
      } else if (pingAt && pingAt.getTime() > now) {
        bucket = 'PING_LATER';
        reason = callLabel ?? l.nextContactNote;
      } else if (pingAt) {
        bucket = 'TO_ANSWER';
        reason = callLabel ? `${callLabel} — call them now` : `Ping them${l.nextContactNote ? `: ${l.nextContactNote}` : ' — the date you set has come'}`;
      } else if (l.holdAt) {
        // Someone is checking something for them, has to send them something,
        // or parked them on purpose.
        bucket = 'ON_HOLD';
        reason = l.holdKind === 'SENDING' ? `To send: ${l.holdNote ?? 'not written down'}` : l.holdNote;
      } else if (!chat) {
        // A lead form or a website enquiry: no chat, so someone has to call.
        bucket = l.lastContactAt ? 'WITH_YOU' : 'TO_ANSWER';
        if (!l.lastContactAt) reason = l.source === 'FACEBOOK_AD' ? 'Lead form — call them' : 'Enquiry — nobody has contacted them';
      } else if (chat.aiPaused && out?.origin === 'AI') {
        // The assistant's last words were "a colleague will message you" and no
        // colleague has. The client is not writing because they were told to wait.
        bucket = 'TO_ANSWER';
        reason = `Promised a colleague: ${chat.aiPausedReason ?? 'the assistant handed this to you'}`;
      } else if (l.quietAt && lastActivity.getTime() <= l.quietAt.getTime()) {
        // The team put them here, and nothing has happened since.
        bucket = 'QUIET';
        reason = `No reply for ${Math.floor(silentFor / DAY_MS)} days`;
      } else {
        bucket = out?.origin === 'AI' ? 'ASSISTANT' : 'WITH_YOU';
        // Long silence is shown, not acted on — moving them is the team's call.
        reason = silentFor >= QUIET_MS
          ? `No reply for ${Math.floor(silentFor / DAY_MS)} days`
          : out || bucket === 'ASSISTANT' ? null : 'Contacted outside the chat';
      }

      return {
        id: l.id,
        name: l.name,
        phone: l.whatsapp ?? l.phone,
        assignees: l.assignees,
        market: l.market,
        type: l.type,
        isInvestor: l.isInvestor,
        source: l.source,
        adLabel: l.adLabel,
        askingFor: l.askingFor,
        budgetMax: l.budgetMax,
        bucket,
        reason,
        lastFrom,
        supplyOnly: (l.intents.length ? l.intents : [l.type]).every((t) => SUPPLY.includes(t)),
        waitingSince,
        shortlisted: l.opportunities.filter((o) => SHORTLISTED.includes(o.stage)).length,
        chat: chat
          ? {
              id: chat.id,
              channel: chat.channel,
              lastMessageAt: chat.lastMessageAt,
              lastPreview: chat.lastPreview,
              unread: chat.unreadCount,
              detailsToConfirm: chat.suggestions.length > 0,
            }
          : null,
        pingAt,
        isCall: l.nextContactKind === 'CALL',
        lastActivity,
        silentFor,
        flag: l.flaggedAt ? { at: l.flaggedAt, note: l.flagNote, by: l.flaggedBy } : null,
        hold: l.holdAt ? { at: l.holdAt, kind: holdKindOf(l.holdKind), note: l.holdNote } : null,
      };
    })
      // A month of silence with nothing planned: off the board until they write.
      .filter((c) => !['QUIET', 'WITH_YOU', 'ASSISTANT'].includes(c.bucket) || c.silentFor < DROP_MS);

    // Most urgent first within each column: waiting longest, then most recent.
    clients.sort((a, b) => {
      if (a.waitingSince && b.waitingSince) return a.waitingSince.getTime() - b.waitingSince.getTime();
      if (a.waitingSince) return -1;
      if (b.waitingSince) return 1;
      return new Date(b.lastActivity).getTime() - new Date(a.lastActivity).getTime();
    });

    return clients;
}

type PipelineRow = Awaited<ReturnType<typeof loadPipeline>>[number];
const publicRow = ({ silentFor: _s, ...c }: PipelineRow) => c;

// GET /api/crm/pipeline — open clients who have not reached a viewing yet
router.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, (await loadPipeline(req.query.market)).map(publicRow));
  })
);

// ── Sort ─────────────────────────────────────────────────────────────────────
// One person at a time, each needing a decision: someone owes them a message,
// or the conversation has gone silent with nothing planned. Every decision
// (reply, book, ping later, hold, not interested, noise) takes them out of the
// queue until something new happens. Ping later, on hold and gone quiet are
// decisions already made, so they never come back here by themselves.
//
//   TO_ANSWER                      — always: a person owes them
//   WITH_YOU / ASSISTANT, silent 3+ days, nothing planned — a stalled talk
const STALLED: PipelineRow['bucket'][] = ['WITH_YOU', 'ASSISTANT'];
const inSort = (c: PipelineRow) =>
  c.bucket === 'TO_ANSWER' || (STALLED.includes(c.bucket) && c.silentFor >= QUIET_MS && !c.pingAt);

function sortQueue(rows: PipelineRow[]) {
  const queue = rows.filter(inSort);
  // People waiting on us first (longest wait first), then stalled talks,
  // freshest first: a week's silence is easier to revive than a month's.
  return [
    ...queue.filter((c) => c.bucket === 'TO_ANSWER'),
    ...queue.filter((c) => c.bucket !== 'TO_ANSWER').sort((a, b) => a.silentFor - b.silentFor),
  ].map((c) => ({
    ...publicRow(c),
    why: c.bucket === 'TO_ANSWER'
      ? c.reason ?? 'Waiting for you'
      : `Stalled: no reply for ${Math.floor(c.silentFor / DAY_MS)} days and nothing planned`,
  }));
}

// GET /api/crm/pipeline/sort — the queue, most urgent first
router.get(
  '/sort',
  asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, sortQueue(await loadPipeline(req.query.market)));
  })
);

// Owner submissions waiting for someone to look. Admin only, like the
// submissions screen itself: reviewing one means setting a price.
const canReviewSubmissions = (req: Request) =>
  ['ADMIN', 'SUPER_ADMIN'].includes(String((req as AuthenticatedRequest).user?.role ?? ''));
const PENDING_SUBMISSIONS = { status: 'PENDING' as const };

// GET /api/crm/pipeline/sort/submissions — owners offering a property, oldest first
router.get(
  '/sort/submissions',
  asyncHandler(async (req: Request, res: Response) => {
    if (!canReviewSubmissions(req)) { sendSuccess(res, []); return; }
    const rows = await prisma.propertySubmission.findMany({
      where: PENDING_SUBMISSIONS,
      orderBy: { createdAt: 'asc' },
      take: 100,
      select: {
        id: true, createdAt: true, source: true, conversationId: true, leadId: true,
        sellerName: true, sellerPhone: true, sellerEmail: true, preferredContact: true,
        title: true, description: true, extraDetails: true, unitKind: true, intent: true,
        bedrooms: true, bathrooms: true, areaSqm: true, floor: true, price: true, currency: true, negotiable: true,
        city: true, neighborhood: true, caza: true, locationUrl: true, images: true, wantsPhotoVisit: true,
      },
    });
    sendSuccess(res, rows);
  })
);

// GET /api/crm/pipeline/sort/planned?since=<ISO> — what Sort has decided, read
// back from the database: who is snoozed until when (and why), who is on hold,
// and every decision since `since` (the phone's own midnight) from the audit
// log, so the list survives closing the app and shows what colleagues did too.
const DONE_ACTIONS = ['PIPELINE_ACTION', 'LOG_LEAD_CONTACT', 'INBOX_REPLY', 'CREATE_OPPORTUNITY'];
const OPEN_STATUSES = { notIn: ['WON', 'LOST', 'ARCHIVED'] as never };

function doneLabel(action: string, d: Record<string, unknown>): string | null {
  if (action === 'PIPELINE_ACTION') {
    const days = Number(d.days) || 7;
    switch (d.action) {
      case 'ping_later': return `Ping in ${days === 30 ? 'a month' : days === 7 ? 'a week' : `${days} days`}`;
      case 'hold': return d.kind === 'PARKED' ? 'Parked' : d.kind === 'SENDING' ? 'To send them something' : 'Checking for them';
      case 'unhold': return 'Taken off hold';
      case 'noise': return 'Noise';
      case 'not_interested': return 'Not interested';
      case 'quiet': return 'Gone quiet';
      default: return null;
    }
  }
  if (action === 'LOG_LEAD_CONTACT') return d.channel === 'CALL' ? 'Called' : 'Contact logged';
  if (action === 'INBOX_REPLY') return 'Replied';
  if (action === 'CREATE_OPPORTUNITY') {
    // Shortlisting and sending details are not decisions; booking is.
    if (d.stage === 'SUGGESTED' || d.stage === 'SHARED') return null;
    return d.stage === 'VIEWING_BOOKED' ? 'Viewing / meeting booked' : 'Deal started';
  }
  return null;
}

router.get(
  '/sort/planned',
  asyncHandler(async (req: Request, res: Response) => {
    const now = new Date();
    const asked = new Date(String(req.query.since ?? ''));
    const floor = new Date(now.getTime() - 7 * DAY_MS);
    const since = Number.isNaN(asked.getTime()) ? new Date(now.getTime() - DAY_MS) : asked < floor ? floor : asked;

    const leadSelect = { id: true, name: true, market: true, phone: true, whatsapp: true } as const;
    const [later, held, logs] = await Promise.all([
      prisma.lead.findMany({
        where: { status: OPEN_STATUSES, nextContactAt: { gt: now } },
        orderBy: { nextContactAt: 'asc' },
        take: 300,
        select: { ...leadSelect, nextContactAt: true, nextContactNote: true },
      }),
      prisma.lead.findMany({
        where: { status: OPEN_STATUSES, holdAt: { not: null } },
        orderBy: { holdAt: 'asc' },
        take: 300,
        select: { ...leadSelect, holdAt: true, holdKind: true, holdNote: true },
      }),
      prisma.adminAuditLog.findMany({
        where: { action: { in: DONE_ACTIONS }, createdAt: { gte: since } },
        orderBy: { createdAt: 'desc' },
        take: 400,
        select: {
          action: true, targetId: true, details: true, createdAt: true,
          admin: { select: { firstName: true, lastName: true, email: true } },
        },
      }),
    ]);

    // A reply is logged against the conversation; the list is about people.
    const convIds = logs.filter((l) => l.action === 'INBOX_REPLY' && l.targetId).map((l) => l.targetId as string);
    const convs = convIds.length
      ? await prisma.conversation.findMany({ where: { id: { in: convIds } }, select: { id: true, leadId: true } })
      : [];
    const leadOfConv = new Map(convs.map((c) => [c.id, c.leadId]));

    const rows = logs
      .map((l) => {
        const leadId = l.action === 'INBOX_REPLY' ? leadOfConv.get(l.targetId ?? '') ?? null : l.targetId;
        const label = doneLabel(l.action, (l.details ?? {}) as Record<string, unknown>);
        const by = [l.admin?.firstName, l.admin?.lastName].filter(Boolean).join(' ') || l.admin?.email || null;
        return leadId && label ? { leadId, label, at: l.createdAt, by } : null;
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);
    // Ten replies to one person are one line: the newest of each kind.
    const seen = new Set<string>();
    const done = rows.filter((r) => {
      const key = `${r.leadId}:${r.label}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const names = done.length
      ? await prisma.lead.findMany({ where: { id: { in: [...new Set(done.map((d) => d.leadId))] } }, select: { id: true, name: true, market: true } })
      : [];
    const nameOf = new Map(names.map((n) => [n.id, n]));

    sendSuccess(res, {
      done: done
        .filter((d) => nameOf.has(d.leadId))
        .map((d) => ({ ...d, name: nameOf.get(d.leadId)!.name, market: nameOf.get(d.leadId)!.market })),
      later: later.map((l) => ({ id: l.id, name: l.name, market: l.market, phone: l.phone ?? l.whatsapp, at: l.nextContactAt, note: l.nextContactNote })),
      hold: held.map((l) => ({ id: l.id, name: l.name, market: l.market, phone: l.phone ?? l.whatsapp, at: l.holdAt, kind: holdKindOf(l.holdKind), note: l.holdNote })),
    });
  })
);

// GET /api/crm/pipeline/sort/count — the menu badge: people, plus owner
// submissions for whoever can review them
router.get(
  '/sort/count',
  asyncHandler(async (req: Request, res: Response) => {
    const [rows, submissions] = await Promise.all([
      loadPipeline(null),
      canReviewSubmissions(req) ? prisma.propertySubmission.count({ where: PENDING_SUBMISSIONS }) : 0,
    ]);
    sendSuccess(res, { count: rows.filter(inSort).length + submissions });
  })
);

// POST /api/crm/pipeline/:id/action — what to do with someone at the front of
// the board who is not becoming a deal (yet).
//   noise          — never wrote back after our first replies. Parked (and the
//                    chat archived) until they write again.
//   quiet          — move to "Gone quiet". Any message or logged contact
//                    afterwards brings them back.
//   ping_later     — snooze until a date; then they are back in "To answer".
//   not_interested — said no. Lost; still in the client list.
//   hold           — "On hold": checking something for them (kind CHECKING),
//                    something to send them (SENDING — the note says what, and
//                    is required) or parked until something happens (PARKED).
//   unhold         — off hold, back to wherever the conversation puts them.
// Every other move takes them off hold.
// POST /api/crm/pipeline/:id/flag — paint the client's cards red for the team
// to look at, with a note; `{ clear: true }` takes it off.
router.post(
  '/:id/flag',
  asyncHandler(async (req: Request, res: Response) => {
    const body = z
      .object({ clear: z.boolean().optional(), note: z.string().trim().max(200).optional() })
      .parse(req.body ?? {});
    const lead = await prisma.lead.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!lead) { sendNotFound(res, 'Lead'); return; }
    const user = (req as AuthenticatedRequest).user;
    const by = [user?.firstName, user?.lastName].filter(Boolean).join(' ') || user?.email || null;
    const data = body.clear
      ? { flaggedAt: null, flagNote: null, flaggedBy: null }
      : { flaggedAt: new Date(), flagNote: body.note || null, flaggedBy: by };
    await prisma.lead.update({ where: { id: lead.id }, data });
    await logAdminAction(body.clear ? 'PIPELINE_UNFLAG' : 'PIPELINE_FLAG', 'lead', lead.id, { note: body.note }, req as AuthenticatedRequest);
    sendSuccess(res, data);
  })
);

router.post(
  '/:id/action',
  asyncHandler(async (req: Request, res: Response) => {
    const body = z
      .object({
        action: z.enum(['noise', 'quiet', 'ping_later', 'not_interested', 'hold', 'unhold']),
        kind: z.enum(HOLD_KINDS).optional(),
        days: z.number().int().min(1).max(180).optional(),
        note: z.string().trim().max(200).optional(),
      })
      // "Send them something" without saying what is no use to whoever picks it up.
      .refine((b) => b.action !== 'hold' || b.kind !== 'SENDING' || Boolean(b.note), { message: 'Write what to send them', path: ['note'] })
      .parse(req.body ?? {});
    const lead = await prisma.lead.findUnique({ where: { id: req.params.id }, select: { id: true, holdNote: true } });
    if (!lead) { sendNotFound(res, 'Lead'); return; }
    const offHold = { holdAt: null, holdKind: null, holdNote: null };

    if (body.action === 'hold') {
      await prisma.lead.update({
        where: { id: lead.id },
        data: {
          holdAt: new Date(), holdKind: body.kind ?? 'CHECKING', holdNote: body.note || null,
          quietAt: null, nextContactAt: null, nextContactNote: null, nextContactKind: null, nextContactBy: null,
        },
      });
    } else if (body.action === 'unhold') {
      await prisma.lead.update({ where: { id: lead.id }, data: offHold });
    } else if (body.action === 'noise') {
      await prisma.lead.update({
        where: { id: lead.id },
        data: { status: 'ARCHIVED', subStatus: 'NO_RESPONSE', nextContactAt: null, nextContactNote: null, nextContactKind: null, nextContactBy: null, ...offHold },
      });
      // Out of the inbox too. Both come back by themselves the moment they write.
      await prisma.conversation.updateMany({ where: { leadId: lead.id, archivedAt: null }, data: { archivedAt: new Date() } });
    } else if (body.action === 'quiet') {
      await prisma.lead.update({ where: { id: lead.id }, data: { quietAt: new Date(), ...offHold } });
    } else if (body.action === 'not_interested') {
      await prisma.lead.update({
        where: { id: lead.id },
        data: { status: 'LOST', nextContactAt: null, nextContactNote: null, nextContactKind: null, nextContactBy: null, closedAt: new Date(), ...offHold },
      });
      // "They said no to everything": their open deals end too. Left alone,
      // a client marked not interested stayed on the board as a Negotiating
      // card. Ruled out rather than deleted, so what they were shown is kept.
      await prisma.leadOpportunity.updateMany({
        where: { leadId: lead.id, stage: { notIn: ['WON', 'REJECTED'] as never } },
        data: { stage: 'REJECTED' as never, rejectionReason: 'CHANGED_MIND' as never },
      });
    } else {
      const days = body.days ?? 7;
      await prisma.lead.update({
        where: { id: lead.id },
        data: {
          nextContactAt: new Date(Date.now() + days * DAY_MS),
          // A snooze replaces a booked call: it is a reminder, not a call.
          nextContactKind: null, nextContactBy: null,
          snoozedAt: new Date(),
          quietAt: null,
          ...offHold,
          // Snoozing again keeps what you meant to do ("send new prices"); a
          // hold's note ("asking the developer for the 3rd floor") carries over.
          ...(body.note || lead.holdNote ? { nextContactNote: body.note || lead.holdNote } : {}),
          subStatus: 'AWAITING_REPLY',
        },
      });
    }
    // A booked call goes with a snooze, a loss or noise.
    calendarChanged();
    // Whatever was decided, the website forms that brought them in are dealt with.
    await markWebsiteItemsHandled(lead.id);
    await logAdminAction('PIPELINE_ACTION', 'lead', lead.id, { action: body.action, days: body.days, kind: body.kind }, req as AuthenticatedRequest);
    sendSuccess(res, { ok: true });
  })
);

export default router;

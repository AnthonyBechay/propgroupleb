import { createHash } from 'node:crypto';
import { prisma } from '@propgroup/db';
import { logger } from '../utils/logger.js';
import { team } from './assignment.service.js';
import { getChatAiSettings } from './ai-settings.service.js';
import { googleEmail, googleFetch, googleReady, GoogleError, saveSyncState, type SyncResult } from './google-account.service.js';

/**
 * The CRM's bookings ↔ the company's Google Calendar.
 *
 * Two kinds of booking: a free call (Lead.nextContactKind = CALL) and a viewing
 * or office meeting (a deal at VIEWING_BOOKED with a date). The CRM is where
 * they live; each has one event in Google whose id is worked out from the
 * booking, so there is no table of links to fall out of step.
 *
 * Both directions:
 *   booked, moved or cancelled in the CRM  → the event follows, within seconds
 *   moved or deleted in Google Calendar    → the booking follows, within 5 min
 * If both moved, the CRM wins. Anything else on that calendar is the office's
 * own: it is read, so no call is offered on top of it, and never changed.
 */

const API = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const TZ = 'Asia/Beirut';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const CALL_MIN = 15;
export const VIEWING_MIN = 60;
const EVERY_MS = 5 * MINUTE;

interface GoogleTime { dateTime?: string; date?: string; timeZone?: string }
export interface GoogleEvent {
  id: string;
  status?: string;
  summary?: string;
  location?: string;
  htmlLink?: string;
  visibility?: string;
  transparency?: string;
  start?: GoogleTime;
  end?: GoogleTime;
  attendees?: Array<{ email?: string; self?: boolean; responseStatus?: string }>;
  extendedProperties?: { private?: Record<string, string> };
}

/** A booking as it should look in Google. */
export interface Wanted {
  key: string;
  kind: 'CALL' | 'VIEWING';
  /** Lead id for a call, deal id for a viewing. */
  id: string;
  leadId: string;
  start: Date;
  minutes: number;
  summary: string;
  description: string;
  /** Invited, so the booking is on their own calendar too. */
  guests: string[];
  hash: string;
}

const eventId = (key: string) => `pg${createHash('sha256').update(key).digest('hex').slice(0, 40)}`;
const startOf = (e: GoogleEvent) => (e.start?.dateTime ? new Date(e.start.dateTime) : null);
const isOurs = (e: GoogleEvent) => e.extendedProperties?.private?.propgroup === '1';

export type Step = 'none' | 'insert' | 'write' | 'delete' | 'move-in-crm' | 'cancel-in-crm';

/**
 * What to do about one booking and its event. `start` in the event's private
 * properties is the time WE last wrote: the event differing from it means a
 * person moved it in Google; the booking differing means it moved in the CRM.
 */
export function decide(wanted: Wanted | null, event: GoogleEvent | null, now = Date.now()): Step {
  if (!wanted) {
    const start = event && startOf(event);
    // A booking that happened stays in the calendar as a record of the day.
    return event && event.status !== 'cancelled' && start && start.getTime() > now ? 'delete' : 'none';
  }
  if (!event) return 'insert';
  const props = event.extendedProperties?.private ?? {};
  const written = props.start ? new Date(props.start).getTime() : NaN;
  const crmUnmoved = written === wanted.start.getTime();
  const ahead = wanted.start.getTime() > now;
  if (event.status === 'cancelled') {
    // `gone` = we deleted it ourselves, and the same time was booked again.
    if (crmUnmoved && props.gone !== '1') return ahead ? 'cancel-in-crm' : 'none';
    return 'write';
  }
  const start = startOf(event);
  if (start && start.getTime() !== written && crmUnmoved) return ahead ? 'move-in-crm' : 'none';
  if (!start || start.getTime() !== wanted.start.getTime() || props.hash !== wanted.hash) return 'write';
  return 'none';
}

// ── What the CRM has booked ──────────────────────────────────────────────────

export interface Booking {
  kind: 'CALL' | 'VIEWING';
  id: string;
  leadId: string;
  name: string;
  phone: string | null;
  market: string;
  start: Date;
  minutes: number;
  /** User ids: who takes the call, or who looks after the client. */
  who: string[];
  property: string | null;
  note: string | null;
}

/** Calls and viewings between two moments, soonest first. The one source for Google and the Calendar page. */
export async function bookings(from: Date, to?: Date): Promise<Booking[]> {
  const when = { gte: from, ...(to ? { lt: to } : {}) };
  const leadSelect = { id: true, name: true, phone: true, whatsapp: true, market: true, assignees: true } as const;
  const [calls, deals] = await Promise.all([
    prisma.lead.findMany({
      where: { nextContactKind: 'CALL', nextContactAt: when },
      select: { ...leadSelect, nextContactAt: true, nextContactBy: true, nextContactNote: true },
    }),
    prisma.leadOpportunity.findMany({
      where: { stage: 'VIEWING_BOOKED', viewingAt: when, lead: { status: { notIn: ['LOST', 'ARCHIVED'] } } },
      select: { id: true, viewingAt: true, listingId: true, buildingId: true, externalTitle: true, nextStep: true, lead: { select: leadSelect } },
    }),
  ]);

  const listingIds = deals.flatMap((d) => d.listingId ?? []);
  const buildingIds = deals.flatMap((d) => d.buildingId ?? []);
  const place = { select: { title: true, ref: true } } as const;
  const [listings, buildings] = await Promise.all([
    listingIds.length
      ? prisma.listing.findMany({ where: { id: { in: listingIds } }, select: { id: true, headline: true, building: place, unit: { select: { ref: true, building: place } } } })
      : [],
    buildingIds.length ? prisma.building.findMany({ where: { id: { in: buildingIds } }, select: { id: true, title: true, ref: true } }) : [],
  ]);
  const titleOf = new Map<string, string>();
  for (const b of buildings) titleOf.set(b.id, [b.title, b.ref && `(${b.ref})`].filter(Boolean).join(' '));
  for (const l of listings) {
    const b = l.building ?? l.unit?.building;
    const ref = l.unit?.ref ?? b?.ref;
    titleOf.set(l.id, [l.headline || b?.title || 'Property', ref && `(${ref})`].filter(Boolean).join(' '));
  }

  return [
    ...calls.map((l): Booking => ({
      kind: 'CALL', id: l.id, leadId: l.id, name: l.name, phone: l.whatsapp ?? l.phone, market: l.market,
      start: l.nextContactAt!, minutes: CALL_MIN, who: l.nextContactBy ? [l.nextContactBy] : l.assignees, property: null,
      note: l.nextContactNote?.replace(/^Free call \(15 min, WhatsApp call\)( — )?/, '') || null,
    })),
    ...deals.map((d): Booking => ({
      kind: 'VIEWING', id: d.id, leadId: d.lead.id, name: d.lead.name, phone: d.lead.whatsapp ?? d.lead.phone, market: d.lead.market,
      start: d.viewingAt!, minutes: VIEWING_MIN, who: d.lead.assignees,
      property: titleOf.get(d.listingId ?? d.buildingId ?? '') ?? d.externalTitle ?? null, note: d.nextStep,
    })),
  ].sort((a, b) => a.start.getTime() - b.start.getTime());
}

async function wantedEvents(from: Date): Promise<Wanted[]> {
  const [rows, people, settings, own] = await Promise.all([bookings(from), team(), getChatAiSettings(), googleEmail()]);
  // The connected account already has every event: it is the calendar they are made on.
  const guests = settings.calls.guests.filter((g) => g !== own?.toLowerCase()).sort();
  const site = (process.env.FRONTEND_URL ?? '').split(',')[0].trim().replace(/\/+$/, '');
  return rows.map((b) => {
    const word = b.kind === 'CALL' ? 'Call' : b.market === 'LEBANON' ? 'Viewing' : 'Meeting';
    const who = b.who.map((id) => people.find((p) => p.id === id)?.name).filter(Boolean).join(', ');
    const summary = `${word}: ${b.name}${b.property ? ` · ${b.property}` : ''}`;
    const phone = (b.phone ?? '').replace(/\D/g, '');
    const description = [
      who && `With: ${who}`,
      b.note,
      phone.length >= 10 && `WhatsApp: https://wa.me/${phone}`,
      site && `Client: ${site}/admin/crm?lead=${b.leadId}`,
    ].filter(Boolean).join('\n');
    const key = `${b.kind}:${b.id}`;
    return {
      key, kind: b.kind, id: b.id, leadId: b.leadId, start: b.start, minutes: b.minutes, summary, description, guests,
      hash: createHash('sha256').update(JSON.stringify([summary, description, ...(guests.length ? [guests] : [])])).digest('hex').slice(0, 24),
    };
  });
}

// ── Google's side ────────────────────────────────────────────────────────────

async function listEvents(params: Record<string, string>): Promise<GoogleEvent[]> {
  const out: GoogleEvent[] = [];
  let pageToken = '';
  do {
    const q = new URLSearchParams({ singleEvents: 'true', maxResults: '2500', ...params, ...(pageToken ? { pageToken } : {}) });
    const page = await googleFetch<{ items?: GoogleEvent[]; nextPageToken?: string }>(`${API}?${q}`);
    out.push(...(page.items ?? []));
    pageToken = page.nextPageToken ?? '';
  } while (pageToken);
  return out;
}

async function getEvent(id: string): Promise<GoogleEvent | null> {
  try {
    return await googleFetch<GoogleEvent>(`${API}/${id}`);
  } catch (err) {
    if (err instanceof GoogleError && (err.status === 404 || err.status === 410)) return null;
    throw err;
  }
}

function body(w: Wanted, existing?: GoogleEvent | null) {
  // Somebody who stretched the event to an hour keeps their hour.
  const was = existing?.start?.dateTime && existing.end?.dateTime
    ? new Date(existing.end.dateTime).getTime() - new Date(existing.start.dateTime).getTime()
    : 0;
  const had = (existing?.extendedProperties?.private?.guests ?? '').split(',').filter(Boolean);
  const end = new Date(w.start.getTime() + (was > 0 ? was : w.minutes * MINUTE));
  return {
    status: 'confirmed',
    summary: w.summary,
    description: w.description,
    // An answer already given ("going") is kept, and so is anyone invited by
    // hand in Google. Only guests we added ourselves are taken off again.
    ...(w.guests.length || had.length
      ? {
          attendees: [
            ...(existing?.attendees ?? []).filter((a) => !had.includes(a.email?.toLowerCase() ?? '') || w.guests.includes(a.email?.toLowerCase() ?? '')),
            ...w.guests.filter((g) => !existing?.attendees?.some((a) => a.email?.toLowerCase() === g)).map((email) => ({ email })),
          ],
        }
      : {}),
    // `date: null` clears an event someone turned into an all-day one.
    start: { dateTime: w.start.toISOString(), timeZone: TZ, ...(existing ? { date: null } : {}) },
    end: { dateTime: end.toISOString(), timeZone: TZ, ...(existing ? { date: null } : {}) },
    extendedProperties: { private: { propgroup: '1', key: w.key, start: w.start.toISOString(), hash: w.hash, gone: '0', guests: w.guests.join(',') } },
  };
}

/** Guests hear about a booking that is still to come, not about a tidy-up of yesterday's. */
const tell = (start: Date | null) => `sendUpdates=${start && start.getTime() > Date.now() ? 'all' : 'none'}`;

const beirut = (at: Date) => new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).format(at);

/** A change made in Google Calendar, applied to the booking — only if it has not moved since. */
async function applyToCrm(w: Wanted, to: Date | null): Promise<boolean> {
  const { count } = w.kind === 'CALL'
    ? await prisma.lead.updateMany({
        where: { id: w.id, nextContactKind: 'CALL', nextContactAt: w.start },
        data: to ? { nextContactAt: to } : { nextContactAt: null, nextContactNote: null, nextContactKind: null, nextContactBy: null },
      })
    : await prisma.leadOpportunity.updateMany({
        where: { id: w.id, stage: 'VIEWING_BOOKED', viewingAt: w.start },
        data: { viewingAt: to },
      });
  if (!count) return false;
  const what = w.summary.split(':')[0];
  await prisma.leadContact.create({
    data: {
      leadId: w.leadId, channel: 'NOTE', createdBy: 'Google Calendar',
      body: to
        ? `${what} moved in Google Calendar from ${beirut(w.start)} to ${beirut(to)} (Beirut time).`
        : `${what} on ${beirut(w.start)} (Beirut time) was deleted in Google Calendar, so the booking was cancelled.`,
    },
  });
  return true;
}

async function run(): Promise<string> {
  const now = Date.now();
  const from = new Date(now - DAY);
  // Google first, the CRM second: an event read here was written from a booking
  // that exists by the time the bookings are read, so a call booked in between
  // is never mistaken for one that was cancelled.
  const live = new Map((await listEvents({ timeMin: from.toISOString(), privateExtendedProperty: 'propgroup=1' })).map((e) => [e.id, e]));
  const wanted = await wantedEvents(from);
  const tally = { sent: 0, removed: 0, fromGoogle: 0 };

  for (const w of wanted) {
    const id = eventId(w.key);
    const event = live.get(id) ?? (await getEvent(id));
    live.delete(id);
    switch (decide(w, event, now)) {
      case 'insert':
        await googleFetch(`${API}?${tell(w.start)}`, { method: 'POST', body: { id, ...body(w) } });
        tally.sent += 1;
        break;
      case 'write':
        await googleFetch(`${API}/${id}?${tell(w.start)}`, { method: 'PATCH', body: body(w, event) });
        tally.sent += 1;
        break;
      case 'move-in-crm': {
        const to = startOf(event!)!;
        if (await applyToCrm(w, to)) {
          await googleFetch(`${API}/${id}?${tell(to)}`, { method: 'PATCH', body: body({ ...w, start: to }, event) });
          tally.fromGoogle += 1;
        }
        break;
      }
      case 'cancel-in-crm':
        if (await applyToCrm(w, null)) tally.fromGoogle += 1;
        break;
    }
  }
  for (const [id, event] of live) {
    if (!isOurs(event) || decide(null, event, now) !== 'delete') continue;
    await googleFetch(`${API}/${id}`, { method: 'PATCH', body: { extendedProperties: { private: { gone: '1' } } } });
    await googleFetch(`${API}/${id}?${tell(startOf(event))}`, { method: 'DELETE' });
    tally.removed += 1;
  }

  const parts = [
    tally.sent ? `${tally.sent} sent to Google` : '',
    tally.removed ? `${tally.removed} removed` : '',
    tally.fromGoogle ? `${tally.fromGoogle} changed from Google` : '',
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'Up to date';
}

let running: Promise<SyncResult> | null = null;

export function syncCalendar(): Promise<SyncResult> {
  running ??= (async () => {
    let result: SyncResult;
    try {
      result = { at: new Date().toISOString(), ok: true, summary: await run() };
      if (result.summary !== 'Up to date') logger.info('Google calendar synced', { summary: result.summary });
    } catch (err) {
      result = { at: new Date().toISOString(), ok: false, summary: (err as Error).message };
      logger.error('Google calendar did not sync', { error: (err as Error).message });
    }
    await saveSyncState({ calendar: result });
    return result;
  })().finally(() => { running = null; });
  return running;
}

const tick = async () => { if (await googleReady()) await syncCalendar(); };

/** Something was booked, moved or cancelled: send it on shortly, without making anyone wait. */
let soon: NodeJS.Timeout | null = null;
export function calendarChanged(): void {
  if (soon) return;
  soon = setTimeout(() => {
    soon = null;
    // A run already under way may have read the bookings before this change.
    void (running ?? Promise.resolve()).then(tick).catch((err) => logger.error('Google calendar sync failed', err));
  }, 1500);
  soon.unref();
}

export function startCalendarSync(): void {
  const safely = () => void tick().catch((err) => logger.error('Google calendar tick failed', err));
  setTimeout(safely, 30_000).unref();
  setInterval(safely, EVERY_MS).unref();
}

// ── The office's own events ──────────────────────────────────────────────────

export interface OtherEvent { id: string; title: string; start: Date; end: Date; allDay: boolean; busy: boolean; link: string | null }

/** Midnight in Beirut at the start of a "2026-12-15" date. */
function beirutMidnight(date: string): Date {
  const utc = new Date(`${date}T00:00:00Z`);
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(utc));
  return new Date(utc.getTime() - hour * 60 * MINUTE);
}

let cache: { key: string; at: number; events: OtherEvent[] } | null = null;

/**
 * What else is on the company calendar. Never throws: with Google down or not
 * connected, calls are still offered and booked as they always were.
 */
export async function otherEvents(from: Date, to: Date): Promise<OtherEvent[]> {
  // To the minute, so the several calls one chat reply makes share one request.
  const key = `${Math.floor(from.getTime() / (5 * MINUTE))}:${Math.floor(to.getTime() / (5 * MINUTE))}`;
  if (cache?.key === key && Date.now() - cache.at < MINUTE) return cache.events;
  try {
    if (!(await googleReady())) return [];
    const events = (await listEvents({ timeMin: from.toISOString(), timeMax: to.toISOString() }))
      .filter((e) => !isOurs(e) && e.status !== 'cancelled' && !e.attendees?.some((a) => a.self && a.responseStatus === 'declined'))
      .flatMap((e): OtherEvent[] => {
        const allDay = Boolean(e.start?.date);
        const start = allDay ? beirutMidnight(e.start!.date!) : startOf(e);
        const end = e.end?.date ? beirutMidnight(e.end.date) : e.end?.dateTime ? new Date(e.end.dateTime) : null;
        if (!start || !end) return [];
        const hidden = e.visibility === 'private' || e.visibility === 'confidential';
        return [{ id: e.id, title: hidden ? 'Busy' : e.summary || 'Busy', start, end, allDay, busy: e.transparency !== 'transparent', link: hidden ? null : e.htmlLink ?? null }];
      });
    cache = { key, at: Date.now(), events };
    return events;
  } catch (err) {
    logger.warn('Google calendar could not be read', { error: (err as Error).message });
    return [];
  }
}

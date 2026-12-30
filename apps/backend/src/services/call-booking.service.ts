import { prisma } from '@propgroup/db';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { getChatAiSettings } from './ai-settings.service.js';
import { team, validAssignees } from './assignment.service.js';
import { holidayOn } from '../utils/holidays.js';
import { calendarChanged, otherEvents, VIEWING_MIN } from './google-calendar.service.js';

/**
 * The free call: 15 minutes on a WhatsApp call, Monday to Friday, 10:00–18:00
 * Beirut time, never on a public holiday. Offered by the assistant once a client is talking (rather than
 * pushing more properties at them), or booked by the team from the client card.
 *
 * A booked call is the client's next contact, marked CALL, with the person
 * taking it — so it shows in Today and on every card with no second calendar.
 * One person cannot be booked twice for the same 15 minutes, nor on top of a
 * viewing of theirs or anything on the company's Google Calendar.
 */

export const CALL_MINUTES = 15;
export const CALL_TZ = 'Asia/Beirut';
const OPEN_HOUR = 10;
const CLOSE_HOUR = 18;
/** Never offer a slot sooner than this: the person taking it needs to see it. */
const LEAD_TIME_MS = 2 * 60 * 60 * 1000;
const MINUTE = 60 * 1000;

/** Minutes Beirut is ahead of UTC at a moment (120 or 180). */
function beirutOffsetMinutes(at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: CALL_TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return Math.round((asUtc - Math.floor(at.getTime() / MINUTE) * MINUTE) / MINUTE);
}

/** The UTC moment of a Beirut wall-clock time. */
function beirutTime(year: number, month: number, day: number, hour: number, minute: number): Date {
  const guess = Date.UTC(year, month, day, hour, minute);
  const offset = beirutOffsetMinutes(new Date(guess));
  const first = new Date(guess - offset * MINUTE);
  // Across a clock change the offset at the answer can differ from the guess.
  const again = beirutOffsetMinutes(first);
  return again === offset ? first : new Date(guess - again * MINUTE);
}

/** Beirut's calendar date and weekday for a moment. */
function beirutDay(at: Date): { year: number; month: number; day: number; weekday: number; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: CALL_TZ, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short', hour: 'numeric', minute: 'numeric',
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  return { year: Number(get('year')), month: Number(get('month')) - 1, day: Number(get('day')), weekday, minutes: Number(get('hour')) * 60 + Number(get('minute')) };
}

/** Why there are no calls that day: a public holiday, or a day off from the settings. */
export function dayOff(at: Date, daysOff: string[]): string | null {
  const d = beirutDay(at);
  const iso = `${d.year}-${String(d.month + 1).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
  return holidayOn(d.year, d.month, d.day) ?? (daysOff.includes(iso) ? 'a day off' : null);
}

/** Inside call hours, on the quarter hour. */
export function isCallTime(at: Date): boolean {
  const d = beirutDay(at);
  return d.weekday >= 1 && d.weekday <= 5 && d.minutes % CALL_MINUTES === 0 && d.minutes >= OPEN_HOUR * 60 && d.minutes + CALL_MINUTES <= CLOSE_HOUR * 60 && at.getSeconds() === 0;
}

/**
 * The client's own time zone, guessed from their WhatsApp number — only for
 * the countries our clients usually write from. Unknown = Beirut only.
 */
const ZONE_BY_PREFIX: Array<[string, string, string]> = [
  ['971', 'Asia/Dubai', 'UAE'],
  ['966', 'Asia/Riyadh', 'Saudi'],
  ['974', 'Asia/Qatar', 'Qatar'],
  ['965', 'Asia/Kuwait', 'Kuwait'],
  ['973', 'Asia/Bahrain', 'Bahrain'],
  ['968', 'Asia/Muscat', 'Oman'],
  ['995', 'Asia/Tbilisi', 'Georgia'],
  ['20', 'Africa/Cairo', 'Egypt'],
  ['33', 'Europe/Paris', 'France'],
  ['49', 'Europe/Berlin', 'Germany'],
  ['44', 'Europe/London', 'UK'],
  ['61', 'Australia/Sydney', 'Sydney'],
  ['1', 'America/New_York', 'New York'],
];

export function clientZone(phone: string | null | undefined): { tz: string; label: string } | null {
  const digits = (phone ?? '').replace(/\D/g, '');
  if (!digits || digits.startsWith('961')) return null;
  const hit = ZONE_BY_PREFIX.find(([prefix]) => digits.startsWith(prefix));
  return hit ? { tz: hit[1], label: hit[2] } : null;
}

const fmt = (at: Date, tz: string, withDay = true) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, ...(withDay ? { weekday: 'short', day: 'numeric', month: 'short' } : {}), hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(at);

/** "Tue 9 Dec, 11:00 Beirut time (12:00 UAE)". */
export function describeCallTime(at: Date, phone?: string | null): string {
  const zone = clientZone(phone);
  const beirut = `${fmt(at, CALL_TZ)} Beirut time`;
  if (!zone) return beirut;
  const theirs = fmt(at, zone.tz, false);
  return theirs === fmt(at, CALL_TZ, false) ? beirut : `${beirut} (${theirs} ${zone.label})`;
}

/** Who takes free calls: the setting, else the first "serious clients" person, else the first admin. */
export async function callTaker(): Promise<string | null> {
  const settings = await getChatAiSettings();
  const people = await team();
  const known = new Set(people.map((p) => p.id));
  if (settings.calls.takenBy && known.has(settings.calls.takenBy)) return settings.calls.takenBy;
  const closer = settings.closers.find((id) => known.has(id));
  if (closer) return closer;
  const admin = await prisma.user.findFirst({
    where: { isActive: true, role: 'SUPER_ADMIN', id: { in: [...known] } },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  });
  return admin?.id ?? people[0]?.id ?? null;
}

/** Calls already booked with this person between two moments. */
async function bookedWith(takerId: string, from: Date, to: Date, exceptLeadId?: string) {
  return prisma.lead.findMany({
    where: {
      nextContactKind: 'CALL',
      nextContactBy: takerId,
      nextContactAt: { gte: new Date(from.getTime() - (CALL_MINUTES - 1) * MINUTE), lt: to },
      ...(exceptLeadId ? { id: { not: exceptLeadId } } : {}),
    },
    select: { id: true, nextContactAt: true },
  });
}

/** Time that is not free for another reason: their viewings, and the company calendar. */
async function busyTimes(takerId: string, from: Date, to: Date, exceptLeadId?: string): Promise<Array<[number, number]>> {
  const [viewings, events] = await Promise.all([
    prisma.leadOpportunity.findMany({
      where: {
        stage: 'VIEWING_BOOKED',
        viewingAt: { gt: new Date(from.getTime() - VIEWING_MIN * MINUTE), lt: to },
        lead: { assignees: { has: takerId }, ...(exceptLeadId ? { id: { not: exceptLeadId } } : {}) },
      },
      select: { viewingAt: true },
    }),
    otherEvents(from, to),
  ]);
  return [
    ...viewings.map((v): [number, number] => [v.viewingAt!.getTime(), v.viewingAt!.getTime() + VIEWING_MIN * MINUTE]),
    ...events.filter((e) => e.busy).map((e): [number, number] => [e.start.getTime(), e.end.getTime()]),
  ];
}
const overlaps = (busy: Array<[number, number]>, start: number) =>
  busy.some(([a, b]) => start < b && start + CALL_MINUTES * MINUTE > a);

/**
 * Free slots, earliest first: the next `days` working days, at most `perDay`
 * a day, spread out (morning, midday, afternoon) so a client has a real choice.
 */
export async function freeCallSlots(takerId: string, opts: { days?: number; perDay?: number; all?: boolean; from?: Date } = {}): Promise<Date[]> {
  const days = opts.days ?? 3;
  const perDay = opts.perDay ?? 3;
  const earliest = Date.now() + LEAD_TIME_MS;
  const { daysOff } = (await getChatAiSettings()).calls;
  const result: Date[] = [];
  let cursor = opts.from && opts.from.getTime() > Date.now() ? opts.from : new Date();
  let found = 0;
  const busy = await busyTimes(takerId, cursor, new Date(cursor.getTime() + 15 * 24 * 60 * MINUTE));
  for (let i = 0; i < 14 && found < days; i++, cursor = new Date(cursor.getTime() + 24 * 60 * MINUTE)) {
    const d = beirutDay(cursor);
    if (d.weekday < 1 || d.weekday > 5 || dayOff(cursor, daysOff)) continue;
    const open = beirutTime(d.year, d.month, d.day, OPEN_HOUR, 0);
    const close = beirutTime(d.year, d.month, d.day, CLOSE_HOUR, 0);
    if (close.getTime() - CALL_MINUTES * MINUTE < earliest) continue;
    const taken = (await bookedWith(takerId, open, close)).map((l) => l.nextContactAt!.getTime());
    const slots: Date[] = [];
    for (let t = open.getTime(); t + CALL_MINUTES * MINUTE <= close.getTime(); t += CALL_MINUTES * MINUTE) {
      if (t < earliest) continue;
      if (taken.some((b) => Math.abs(b - t) < CALL_MINUTES * MINUTE) || overlaps(busy, t)) continue;
      slots.push(new Date(t));
    }
    if (!slots.length) continue;
    found += 1;
    if (opts.all) { result.push(...slots); continue; }
    // Prefer round hours, spread across the day.
    const round = slots.filter((s) => beirutDay(s).minutes % 60 === 0);
    const pool = round.length >= perDay ? round : slots;
    const pick = perDay === 1 ? [pool[0]] : Array.from({ length: Math.min(perDay, pool.length) }, (_, k) => pool[Math.round((k * (pool.length - 1)) / Math.max(1, perDay - 1))]);
    result.push(...new Set(pick));
  }
  return result;
}

export interface BookedCall { at: Date; takerId: string; takerName: string; label: string }

/**
 * Book (or move) a client's free call. Refuses a time outside call hours or
 * one the person taking it already has.
 */
export async function bookCall(
  leadId: string,
  at: Date,
  opts: { takerId?: string | null; note?: string; by?: string }
): Promise<BookedCall> {
  if (Number.isNaN(at.getTime())) throw new AppError('That is not a valid time', 400);
  if (!isCallTime(at)) throw new AppError('Free calls are Monday to Friday, 10:00–18:00 Beirut time, on the quarter hour', 400);
  if (at.getTime() < Date.now()) throw new AppError('That time has already passed', 400);
  const off = dayOff(at, (await getChatAiSettings()).calls.daysOff);
  if (off) throw new AppError(`No calls that day: it is ${off}`, 400);
  const takerId = opts.takerId ? (await validAssignees([opts.takerId]))[0] : await callTaker();
  if (!takerId) throw new AppError('Nobody on the team can take calls yet', 409);
  const clash = await bookedWith(takerId, at, new Date(at.getTime() + CALL_MINUTES * MINUTE), leadId);
  if (clash.length) throw new AppError('That time is already booked with someone else', 409);
  const callEnd = new Date(at.getTime() + CALL_MINUTES * MINUTE);
  if (overlaps(await busyTimes(takerId, at, callEnd, leadId), at.getTime())) throw new AppError('Something else is in the calendar at that time', 409);

  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { id: true, name: true, whatsapp: true, phone: true, assignees: true } });
  if (!lead) throw new AppError('Client not found', 404);
  const people = await team();
  const takerName = people.find((p) => p.id === takerId)?.name ?? 'the team';
  const label = describeCallTime(at, lead.whatsapp ?? lead.phone);
  const note = `Free call (${CALL_MINUTES} min, WhatsApp call)${opts.note ? ` — ${opts.note.trim()}` : ''}`.slice(0, 500);

  await prisma.$transaction([
    prisma.lead.update({
      where: { id: leadId },
      data: {
        nextContactAt: at,
        nextContactNote: note,
        nextContactKind: 'CALL',
        nextContactBy: takerId,
        snoozedAt: null,
        // Whoever takes the call is on the card.
        assignees: Array.from(new Set([...lead.assignees, takerId])),
      },
    }),
    prisma.leadContact.create({
      data: {
        leadId,
        channel: 'NOTE',
        body: `Free call booked for ${fmt(at, CALL_TZ)} Beirut time with ${takerName}${opts.by ? ` (by ${opts.by})` : ''}.${opts.note ? ` ${opts.note.trim()}` : ''}`.slice(0, 1000),
        createdBy: opts.by ?? null,
      },
    }),
  ]);
  calendarChanged();
  logger.info('Free call booked', { leadId, at: at.toISOString(), takerId, by: opts.by ?? 'team' });
  return { at, takerId, takerName, label };
}

/** Cancel a booked call. The client's other details stay. */
export async function cancelCall(leadId: string): Promise<void> {
  await prisma.lead.updateMany({
    where: { id: leadId, nextContactKind: 'CALL' },
    data: { nextContactAt: null, nextContactNote: null, nextContactKind: null, nextContactBy: null },
  });
  calendarChanged();
}

/** Hand a booked call to someone else. Refused if they are already busy then. */
export async function reassignCall(leadId: string, takerId: string): Promise<void> {
  const [id] = await validAssignees([takerId]);
  if (!id) throw new AppError('Unknown team member', 400);
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { nextContactAt: true, nextContactKind: true, assignees: true } });
  if (!lead?.nextContactAt) throw new AppError('No contact is planned for this client', 409);
  if (lead.nextContactKind === 'CALL') {
    const clash = await bookedWith(id, lead.nextContactAt, new Date(lead.nextContactAt.getTime() + CALL_MINUTES * MINUTE), leadId);
    if (clash.length) throw new AppError('They already have a call at that time', 409);
  }
  await prisma.lead.update({
    where: { id: leadId },
    data: { nextContactBy: id, assignees: Array.from(new Set([...lead.assignees, id])) },
  });
  calendarChanged();
}

/**
 * A nudge to whoever takes the call, 10 minutes before. The client gets no
 * automatic reminder — the team sends that themselves. Remembered in memory:
 * after a restart a call may be nudged twice, never missed.
 */
const nudged = new Set<string>();
async function callSweep(): Promise<void> {
  const now = Date.now();
  const due = await prisma.lead.findMany({
    where: { nextContactKind: 'CALL', nextContactAt: { gte: new Date(now), lte: new Date(now + 10 * MINUTE) } },
    select: { id: true, name: true, nextContactAt: true, nextContactBy: true, nextContactNote: true, conversations: { select: { id: true }, take: 1 } },
  });
  if (!due.length) return;
  const { notifyTeam } = await import('./push.service.js');
  for (const lead of due) {
    const key = `${lead.id}:${lead.nextContactAt!.getTime()}`;
    if (nudged.has(key)) continue;
    nudged.add(key);
    const message = {
      title: `Call ${lead.name} at ${fmt(lead.nextContactAt!, CALL_TZ, false)}`,
      body: lead.nextContactNote ?? 'Free call (WhatsApp)',
      url: lead.conversations[0] ? `/admin/inbox?c=${lead.conversations[0].id}` : `/admin/crm?focus=${lead.id}`,
      tag: `call-${lead.id}`,
      kind: 'needs_you' as const,
    };
    if (lead.nextContactBy) await notifyTeam(message, { userId: lead.nextContactBy });
    else await notifyTeam(message);
  }
}

export function startCallSweep(): void {
  setInterval(() => void callSweep().catch((err) => logger.error('Call sweep failed', err)), MINUTE).unref();
}

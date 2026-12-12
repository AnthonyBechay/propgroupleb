import { createHash } from 'node:crypto';
import { prisma } from '@propgroup/db';
import { logger } from '../utils/logger.js';
import { googleFetch, googleReady, saveSyncState, syncState, type SyncResult } from './google-account.service.js';

/**
 * Clients ↔ Google Contacts, so any phone signed in to the company account
 * shows a client's name when they call or write, and what somebody adds to the
 * contact on their phone reaches the client card.
 *
 * Runs every 15 minutes and is safe to run twice. The rules:
 *   - every client with a real name and a number gets a contact, labelled
 *     "PropGroup clients"; noise (ARCHIVED) does not
 *   - a name, email or number changed on one side is changed on the other. Both
 *     changed since the last run: the CRM wins
 *   - the contact's notes are shown on the client card, apart from our own.
 *     They are only ever written in Google
 *   - a number already in Google Contacts is matched to its client. It shares
 *     notes, email and extra numbers, but each side keeps its own name
 *   - emptying a field in Google empties nothing here
 *   - nothing is deleted on either side: a contact deleted in Google is not
 *     brought back, and contacts who are not clients are never brought in
 */

const API = 'https://people.googleapis.com/v1';
const BATCH = 200;
const EVERY_MS = 15 * 60 * 1000;
const LABEL = 'PropGroup clients';

interface Person {
  resourceName?: string;
  etag?: string;
  metadata?: unknown;
  names?: Array<{ displayName?: string; unstructuredName?: string }>;
  phoneNumbers?: Array<{ value?: string; canonicalForm?: string; type?: string }>;
  emailAddresses?: Array<{ value?: string }>;
  biographies?: Array<{ value?: string }>;
  clientData?: Array<{ key?: string; value?: string }>;
}
const FIELDS = 'names,phoneNumbers,emailAddresses,biographies,clientData,metadata';

const digitsOf = (v: string | null | undefined) => (v ?? '').replace(/\D/g, '');

/**
 * A number as a phone dials it from anywhere: "+9613123456". Numbers are typed
 * into the CRM every possible way; short ones are Lebanese.
 */
export function internationalNumber(raw: string | null | undefined): string | null {
  const text = (raw ?? '').trim();
  let digits = digitsOf(text);
  if (!digits) return null;
  if (text.startsWith('+')) return digits.length >= 8 ? `+${digits}` : null;
  if (digits.startsWith('00')) return digits.length >= 10 ? `+${digits.slice(2)}` : null;
  digits = digits.replace(/^0+/, '');
  if (digits.length === 7 || digits.length === 8) return `+961${digits}`;
  return digits.length >= 10 && digits.length <= 15 ? `+${digits}` : null;
}

/** "Nael", not "+961 3 712 345" or "Unknown". */
export function realName(name: string | null | undefined): string | null {
  const n = (name ?? '').replace(/\s+/g, ' ').trim();
  if (!/\p{L}{2,}/u.test(n)) return null;
  if (/^(unknown|no name|whatsapp|instagram|facebook|client|lead)\b/i.test(n)) return null;
  return n.slice(0, 120);
}

/** What each side said at the end of the last run. A side that differs from it has been edited since. */
interface Base { crm: CrmSide; google: GoogleSide }
interface CrmSide { name: string | null; email: string | null; phone: string | null }
interface GoogleSide { name: string | null; emails: string[]; numbers: string[] }

const crmKey = (c: CrmSide) => JSON.stringify([c.name, c.phone, c.email]);
const baseKey = (b: Base | null) => b && JSON.stringify([crmKey(b.crm), b.google.name, b.google.emails, b.google.numbers]);
const hashOf = (c: CrmSide) => createHash('sha256').update(crmKey(c)).digest('hex').slice(0, 32);
/** Google refuses a whole batch for one bad address, so a mistyped one stays here. */
const realEmail = (e: string | null | undefined) => { const v = e?.trim(); return v && v.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null; };
const sameEmail = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const sideOf = (p: Person): GoogleSide => ({
  name: realName(p.names?.[0]?.displayName ?? p.names?.[0]?.unstructuredName),
  emails: (p.emailAddresses ?? []).flatMap((e) => e.value?.trim() || []),
  numbers: (p.phoneNumbers ?? []).flatMap((n) => n.canonicalForm ?? internationalNumber(n.value) ?? []),
});
const noteOf = (p: Person) => p.biographies?.[0]?.value?.trim().slice(0, 4000) || null;

const chunks = <T>(rows: T[]): T[][] =>
  Array.from({ length: Math.ceil(rows.length / BATCH) }, (_, i) => rows.slice(i * BATCH, (i + 1) * BATCH));

async function contactGroup(): Promise<string> {
  const known = (await syncState()).contactGroup;
  const { contactGroups = [] } = await googleFetch<{ contactGroups?: Array<{ resourceName: string; name: string }> }>(`${API}/contactGroups?pageSize=1000`);
  const found = contactGroups.find((g) => g.resourceName === known) ?? contactGroups.find((g) => g.name === LABEL);
  const name = found?.resourceName
    ?? (await googleFetch<{ resourceName: string }>(`${API}/contactGroups`, { method: 'POST', body: { contactGroup: { name: LABEL } } })).resourceName;
  if (name !== known) await saveSyncState({ contactGroup: name });
  return name;
}

async function allPeople(): Promise<Person[]> {
  const out: Person[] = [];
  let pageToken = '';
  do {
    const q = new URLSearchParams({ personFields: FIELDS, pageSize: '1000', ...(pageToken ? { pageToken } : {}) });
    const page = await googleFetch<{ connections?: Person[]; nextPageToken?: string }>(`${API}/people/me/connections?${q}`);
    out.push(...(page.connections ?? []));
    pageToken = page.nextPageToken ?? '';
  } while (pageToken);
  return out;
}

/** Contacts by their id, asked for one by one: also finds one that was merged into another. */
async function peopleById(ids: string[]): Promise<Map<string, Person>> {
  const out = new Map<string, Person>();
  for (const batch of chunks([...new Set(ids)])) {
    const q = new URLSearchParams({ personFields: FIELDS });
    for (const id of batch) q.append('resourceNames', id);
    const { responses = [] } = await googleFetch<{ responses?: Array<{ person?: Person; requestedResourceName?: string }> }>(`${API}/people:batchGet?${q}`);
    for (const r of responses) if (r.person?.etag && r.person.resourceName) out.set(r.requestedResourceName ?? r.person.resourceName, r.person);
  }
  return out;
}

const CLIENT_KEY = 'propgroupClient';
const clientOf = (p: Person) => p.clientData?.find((d) => d.key === CLIENT_KEY)?.value;

type Mask = 'names' | 'phoneNumbers' | 'emailAddresses';
export interface Plan {
  /** To change on the client. */
  crm: { name?: string; email?: string };
  /** Numbers somebody added to the contact. */
  newNumbers: string[];
  /** To change on the contact. */
  google: { names?: Person['names']; phoneNumbers?: Person['phoneNumbers']; emailAddresses?: Person['emailAddresses'] };
}

/**
 * Who changed what since the last run. The whole two-way rule is here: an edit
 * in the CRM goes out, otherwise an edit in Google comes in.
 */
export function plan(crm: CrmSide, person: Person, base: Base, owned: boolean): Plan {
  const now = sideOf(person);
  const out: Plan = { crm: {}, newNumbers: [], google: {} };

  // Names only where we made the contact; one the team had keeps theirs.
  if (owned) {
    if (crm.name !== base.crm.name) {
      if (crm.name && crm.name !== now.name) out.google.names = [{ unstructuredName: crm.name }];
    } else if (now.name && now.name !== base.google.name && now.name !== crm.name) out.crm.name = now.name;
  }

  const inGoogle = (email: string) => now.emails.some((e) => sameEmail(e, email));
  if (crm.email !== base.crm.email) {
    if (crm.email && !inGoogle(crm.email)) {
      // The address it replaces goes; any other was added on the phone and stays.
      const rest = (person.emailAddresses ?? []).filter((e) => !base.crm.email || !sameEmail(e.value ?? '', base.crm.email));
      out.google.emailAddresses = [{ value: crm.email }, ...rest];
    }
  } else if (JSON.stringify(now.emails) !== JSON.stringify(base.google.emails) && !(crm.email && inGoogle(crm.email))) {
    const email = now.emails.find((e) => realEmail(e));
    if (email) out.crm.email = email;
  }

  if (owned && crm.phone && crm.phone !== base.crm.phone && !now.numbers.includes(crm.phone)) {
    out.google.phoneNumbers = [{ value: crm.phone, type: 'mobile' }, ...(person.phoneNumbers ?? [])];
  }
  out.newNumbers = [...new Set(now.numbers)].filter((n) => !base.google.numbers.includes(n));
  return out;
}

async function run(): Promise<string> {
  const leads = await prisma.lead.findMany({
    where: { status: { not: 'ARCHIVED' } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, name: true, phone: true, whatsapp: true, waId: true, email: true, googleContact: true },
  });
  const tally = { added: 0, matched: 0, sent: 0, received: 0 };
  const people = await allPeople();
  const byId = new Map(people.map((p) => [p.resourceName!, p]));
  const byNumber = new Map<string, Person>();
  for (const p of people) for (const n of sideOf(p).numbers) if (!byNumber.has(n)) byNumber.set(n, p);

  const numbersOf = (l: { phone: string | null; whatsapp: string | null; waId: string | null }) =>
    [l.waId && `+${digitsOf(l.waId)}`, l.whatsapp, l.phone].flatMap((n) => internationalNumber(n) ?? []);
  /** Whose number it is, so one client's is never added to another. */
  const ownerOf = new Map<string, string>();
  for (const l of leads) for (const n of numbersOf(l)) if (!ownerOf.has(n)) ownerOf.set(n, l.id);

  type Link = { resourceName: string; owned: boolean; base: Base | null; note: string | null };
  const saveLink = (leadId: string, crm: CrmSide, link: Link) => {
    const data = { resourceName: link.resourceName, owned: link.owned, hash: hashOf(crm), base: link.base as never, note: link.note, removedAt: null, syncedAt: new Date() };
    return prisma.googleContactLink.upsert({ where: { leadId }, create: { leadId, ...data }, update: data });
  };

  // ── Who is who ─────────────────────────────────────────────────────────────
  const fresh: Array<{ leadId: string; crm: CrmSide }> = [];
  const linked: Array<{ lead: (typeof leads)[number]; crm: CrmSide; saved: Link | null; link: Link }> = [];
  const taken = new Set<string>();
  for (const lead of leads) {
    const crm: CrmSide = { name: realName(lead.name), phone: numbersOf(lead)[0] ?? null, email: realEmail(lead.email) };
    const was = lead.googleContact;
    if (was) {
      if (was.removedAt) continue;
      const saved = { resourceName: was.resourceName, owned: was.owned, base: was.base as unknown as Base | null, note: was.note };
      linked.push({ lead, crm, saved, link: { ...saved } });
      continue;
    }
    if (!crm.name || !crm.phone) continue;
    const person = byNumber.get(crm.phone);
    if (person) {
      // Ours from a run that stopped halfway, or one the team already had.
      linked.push({ lead, crm, saved: null, link: { resourceName: person.resourceName!, owned: clientOf(person) === lead.id, base: null, note: null } });
      tally.matched += 1;
    } else if (!taken.has(crm.phone)) {
      // Two client cards with one number make one contact; the second is
      // matched to it on the next run.
      taken.add(crm.phone);
      fresh.push({ leadId: lead.id, crm });
    }
  }

  // ── New contacts ───────────────────────────────────────────────────────────
  if (fresh.length) {
    const group = await contactGroup();
    for (const batch of chunks(fresh)) {
      const { createdPeople = [] } = await googleFetch<{ createdPeople?: Array<{ person?: Person }> }>(`${API}/people:batchCreateContacts`, {
        method: 'POST',
        body: {
          readMask: FIELDS,
          contacts: batch.map(({ leadId, crm }) => ({
            contactPerson: {
              names: [{ unstructuredName: crm.name }],
              phoneNumbers: [{ value: crm.phone, type: 'mobile' }],
              ...(crm.email ? { emailAddresses: [{ value: crm.email }] } : {}),
              clientData: [{ key: CLIENT_KEY, value: leadId }],
              // My Contacts as well as our label: phones only sync the former.
              memberships: ['contactGroups/myContacts', group].map((g) => ({ contactGroupMembership: { contactGroupResourceName: g } })),
            },
          })),
        },
      });
      const byLead = new Map(batch.map((w) => [w.leadId, w]));
      for (const { person } of createdPeople) {
        const w = person ? byLead.get(clientOf(person) ?? '') : undefined;
        if (!w || !person?.resourceName) continue;
        await saveLink(w.leadId, w.crm, { resourceName: person.resourceName, owned: true, base: { crm: w.crm, google: sideOf(person) }, note: null });
        tally.added += 1;
      }
    }
  }

  // ── Both ways ──────────────────────────────────────────────────────────────
  // Not in the list: merged into another contact, or deleted. Ask before
  // deciding, so a short answer from Google never reads as "all deleted".
  const missing = linked.filter((x) => !byId.has(x.link.resourceName)).map((x) => x.link.resourceName);
  if (missing.length) for (const [id, p] of await peopleById(missing)) byId.set(id, p);

  type Push = { item: (typeof linked)[number]; person: Person; changes: Plan['google'] };
  const pushes = new Map<string, Push[]>();
  const pushing = new Set<string>();
  for (const item of linked) {
    const { lead, crm, link, saved } = item;
    const person = byId.get(link.resourceName);
    if (!person) {
      // Somebody deleted it in Google. That was a decision; leave it.
      if (saved) await prisma.googleContactLink.update({ where: { leadId: lead.id }, data: { removedAt: new Date() } });
      continue;
    }
    link.resourceName = person.resourceName!;
    const now = sideOf(person);
    // First comparison: nothing is known about the past, so everything the CRM
    // has counts as its edit, and what only Google has counts as new there. A
    // contact we made and have not changed since holds what we sent.
    const base: Base = link.base ?? (lead.googleContact?.owned && lead.googleContact.hash === hashOf(crm)
      ? { crm, google: { name: crm.name, emails: crm.email ? [crm.email] : [], numbers: crm.phone ? [crm.phone] : [] } }
      : { crm: { name: null, email: null, phone: null }, google: { name: now.name, emails: [], numbers: crm.phone ? [crm.phone] : [] } });
    const todo = plan(crm, person, base, link.owned);

    // Google → CRM. Only if the client still says what was read above.
    if (todo.crm.name || todo.crm.email) {
      const { count } = await prisma.lead.updateMany({ where: { id: lead.id, name: lead.name, email: lead.email }, data: todo.crm });
      // Edited here in the last few seconds: look again next time.
      if (!count) continue;
      if (todo.crm.name) {
        await googleNote(lead.id, `Name changed in Google Contacts from ${lead.name} to ${todo.crm.name}.`);
        crm.name = realName(todo.crm.name);
      }
      if (todo.crm.email) {
        await googleNote(lead.id, `Email ${lead.email ? `changed in Google Contacts from ${lead.email} to` : 'added from Google Contacts:'} ${todo.crm.email}`);
        crm.email = todo.crm.email;
      }
    }
    const mine = new Set(numbersOf(lead));
    let received = Boolean(todo.crm.name || todo.crm.email);
    for (const number of todo.newNumbers) {
      if (mine.has(number) || (ownerOf.get(number) ?? lead.id) !== lead.id) continue;
      // The client has two number fields. WhatsApp keeps the one they write
      // from; the other takes the new number if it is empty or repeats it.
      const spare = lead.whatsapp && (!lead.phone || internationalNumber(lead.phone) === internationalNumber(lead.whatsapp));
      const { count } = spare
        ? await prisma.lead.updateMany({ where: { id: lead.id, phone: lead.phone, whatsapp: lead.whatsapp }, data: { phone: number } })
        : { count: 0 };
      if (count) lead.phone = number;
      await googleNote(lead.id, `Another number added in Google Contacts: ${number}`);
      mine.add(number);
      ownerOf.set(number, lead.id);
      received = true;
    }
    const note = noteOf(person);
    if (note !== link.note) { link.note = note; received = true; }
    if (received) tally.received += 1;

    link.base = { crm: { ...crm }, google: now };
    const mask = (Object.keys(todo.google) as Mask[]).sort().join(',');
    if (mask) {
      // Saved as "still to send" first: if Google refuses the change it is
      // tried again, and what came in above is not taken as new a second time.
      await saveLink(lead.id, crm, { ...link, base: { crm: base.crm, google: now } });
      // Two clients on one contact: the second one's change goes next time,
      // once the contact has been read again.
      if (pushing.has(link.resourceName)) continue;
      pushing.add(link.resourceName);
      pushes.set(mask, [...(pushes.get(mask) ?? []), { item, person, changes: todo.google }]);
    } else if (!saved || baseKey(saved.base) !== baseKey(link.base) || saved.note !== link.note || saved.resourceName !== link.resourceName) {
      await saveLink(lead.id, crm, link);
    }
  }

  // CRM → Google, the contacts that need the same fields changed together.
  for (const [updateMask, rows] of pushes) {
    for (const batch of chunks(rows)) {
      const contacts = Object.fromEntries(batch.map(({ person: p, changes }) => [p.resourceName!, { resourceName: p.resourceName, etag: p.etag, metadata: p.metadata, ...changes }]));
      const { updateResult = {} } = await googleFetch<{ updateResult?: Record<string, { person?: Person }> }>(`${API}/people:batchUpdateContacts`, {
        method: 'POST',
        body: { contacts, updateMask, readMask: FIELDS },
      });
      for (const { item, person, changes } of batch) {
        item.link.base!.google = sideOf(updateResult[person.resourceName!]?.person ?? { ...person, ...changes });
        await saveLink(item.lead.id, item.crm, item.link);
        tally.sent += 1;
      }
    }
  }

  const parts = [
    tally.added ? `${tally.added} added` : '',
    tally.matched ? `${tally.matched} already in Google` : '',
    tally.sent ? `${tally.sent} sent to Google` : '',
    tally.received ? `${tally.received} changed from Google` : '',
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'Up to date';
}

/** On the client's card, so a name that changed by itself has an explanation. */
const googleNote = (leadId: string, body: string) =>
  prisma.leadContact.create({ data: { leadId, channel: 'NOTE', body, createdBy: 'Google Contacts' } });

let running: Promise<SyncResult> | null = null;

/** One run at a time; a second caller gets the run already under way. */
export function syncContacts(): Promise<SyncResult> {
  running ??= (async () => {
    let result: SyncResult;
    try {
      result = { at: new Date().toISOString(), ok: true, summary: await run() };
      if (result.summary !== 'Up to date') logger.info('Google contacts synced', { summary: result.summary });
    } catch (err) {
      result = { at: new Date().toISOString(), ok: false, summary: (err as Error).message };
      logger.error('Google contacts did not sync', { error: (err as Error).message });
    }
    await saveSyncState({ contacts: result });
    return result;
  })().finally(() => { running = null; });
  return running;
}

export function startContactsSync(): void {
  const tick = async () => { if (await googleReady()) await syncContacts(); };
  const safely = () => void tick().catch((err) => logger.error('Google contacts tick failed', err));
  setTimeout(safely, 60_000).unref();
  setInterval(safely, EVERY_MS).unref();
}

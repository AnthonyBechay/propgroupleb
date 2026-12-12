import { createHash } from 'node:crypto';
import { prisma } from '@propgroup/db';
import { logger } from '../utils/logger.js';
import { googleFetch, googleReady, saveSyncState, syncState, type SyncResult } from './google-account.service.js';

/**
 * Clients → Google Contacts, so any phone signed in to the company account
 * shows a client's name when they call or write.
 *
 * Runs every 15 minutes and is safe to run twice. The rules:
 *   - every client with a real name and a number gets a contact, labelled
 *     "PropGroup clients"; noise (ARCHIVED) does not
 *   - a number already in Google Contacts is left exactly as the team typed it
 *   - a name or number changed in the CRM is changed on contacts WE made
 *   - nothing is ever deleted from Google, and a contact someone deleted there
 *     is not brought back
 */

const API = 'https://people.googleapis.com/v1';
const BATCH = 200;
const EVERY_MS = 15 * 60 * 1000;
const LABEL = 'PropGroup clients';

interface Person {
  resourceName?: string;
  etag?: string;
  metadata?: unknown;
  names?: Array<{ givenName?: string; unstructuredName?: string }>;
  phoneNumbers?: Array<{ value?: string; canonicalForm?: string; type?: string }>;
  emailAddresses?: Array<{ value?: string }>;
  clientData?: Array<{ key?: string; value?: string }>;
}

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

interface Wanted { leadId: string; name: string; phone: string; email: string | null; hash: string }

const hashOf = (w: Omit<Wanted, 'hash' | 'leadId'>) =>
  createHash('sha256').update(JSON.stringify([w.name, w.phone, w.email])).digest('hex').slice(0, 32);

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

/** Every contact in the account, by number. */
async function existingByNumber(): Promise<Map<string, Person>> {
  const map = new Map<string, Person>();
  let pageToken = '';
  do {
    const q = new URLSearchParams({ personFields: 'phoneNumbers,clientData', pageSize: '1000', ...(pageToken ? { pageToken } : {}) });
    const page = await googleFetch<{ connections?: Person[]; nextPageToken?: string }>(`${API}/people/me/connections?${q}`);
    for (const p of page.connections ?? []) {
      for (const n of p.phoneNumbers ?? []) {
        const number = n.canonicalForm ?? internationalNumber(n.value);
        if (number && !map.has(number)) map.set(number, p);
      }
    }
    pageToken = page.nextPageToken ?? '';
  } while (pageToken);
  return map;
}

const CLIENT_KEY = 'propgroupClient';
const clientOf = (p: Person) => p.clientData?.find((d) => d.key === CLIENT_KEY)?.value;

async function run(): Promise<string> {
  const leads = await prisma.lead.findMany({
    where: { status: { not: 'ARCHIVED' } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, name: true, phone: true, whatsapp: true, waId: true, email: true, googleContact: true },
  });

  const create: Wanted[] = [];
  const update: Array<Wanted & { resourceName: string }> = [];
  for (const l of leads) {
    const name = realName(l.name);
    const phone = internationalNumber(l.waId ? `+${digitsOf(l.waId)}` : l.whatsapp) ?? internationalNumber(l.phone);
    if (!name || !phone) continue;
    const fields = { name, phone, email: l.email?.trim() || null };
    const wanted = { leadId: l.id, ...fields, hash: hashOf(fields) };
    const link = l.googleContact;
    if (!link) create.push(wanted);
    else if (link.owned && !link.removedAt && link.hash !== wanted.hash) update.push({ ...wanted, resourceName: link.resourceName });
  }

  let added = 0;
  let matched = 0;
  let changed = 0;

  const link = (w: Wanted, resourceName: string, owned: boolean) =>
    prisma.googleContactLink.upsert({
      where: { leadId: w.leadId },
      create: { leadId: w.leadId, resourceName, owned, hash: w.hash },
      update: { resourceName, owned, hash: w.hash, removedAt: null, syncedAt: new Date() },
    });

  if (create.length) {
    const existing = await existingByNumber();
    const fresh: Wanted[] = [];
    const taken = new Set<string>();
    for (const w of create) {
      const person = existing.get(w.phone);
      if (person?.resourceName) {
        // Ours from a run that stopped halfway, or one the team already had.
        await link(w, person.resourceName, clientOf(person) === w.leadId);
        matched += 1;
      } else if (!taken.has(w.phone)) {
        // Two client cards with one number make one contact; the second is
        // matched to it on the next run.
        taken.add(w.phone);
        fresh.push(w);
      }
    }
    if (fresh.length) {
      const group = await contactGroup();
      for (const batch of chunks(fresh)) {
        const { createdPeople = [] } = await googleFetch<{ createdPeople?: Array<{ person?: Person }> }>(`${API}/people:batchCreateContacts`, {
          method: 'POST',
          body: {
            readMask: 'names,clientData',
            contacts: batch.map((w) => ({
              contactPerson: {
                names: [{ unstructuredName: w.name }],
                phoneNumbers: [{ value: w.phone, type: 'mobile' }],
                ...(w.email ? { emailAddresses: [{ value: w.email }] } : {}),
                clientData: [{ key: CLIENT_KEY, value: w.leadId }],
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
          await link(w, person.resourceName, true);
          added += 1;
        }
      }
    }
  }

  for (const batch of chunks(update)) {
    const q = new URLSearchParams({ personFields: 'names,phoneNumbers,emailAddresses,metadata' });
    for (const w of batch) q.append('resourceNames', w.resourceName);
    const { responses = [] } = await googleFetch<{ responses?: Array<{ person?: Person; requestedResourceName?: string }> }>(`${API}/people:batchGet?${q}`);
    const people = new Map(responses.filter((r) => r.person?.etag).map((r) => [r.requestedResourceName ?? r.person!.resourceName!, r.person!]));
    const contacts: Record<string, Person> = {};
    for (const w of batch) {
      const p = people.get(w.resourceName);
      if (!p) {
        // Somebody deleted it in Google. That was a decision; leave it.
        await prisma.googleContactLink.update({ where: { leadId: w.leadId }, data: { removedAt: new Date() } });
        continue;
      }
      const numbers = p.phoneNumbers ?? [];
      const emails = p.emailAddresses ?? [];
      contacts[w.resourceName] = {
        resourceName: p.resourceName, etag: p.etag, metadata: p.metadata,
        names: [{ unstructuredName: w.name }],
        // Numbers and addresses added on the phone stay; ours is added if missing.
        phoneNumbers: numbers.some((n) => (n.canonicalForm ?? internationalNumber(n.value)) === w.phone) ? numbers : [{ value: w.phone, type: 'mobile' }, ...numbers],
        emailAddresses: !w.email || emails.some((e) => e.value?.toLowerCase() === w.email!.toLowerCase()) ? emails : [{ value: w.email }, ...emails],
      };
    }
    const names = Object.keys(contacts);
    if (!names.length) continue;
    await googleFetch(`${API}/people:batchUpdateContacts`, {
      method: 'POST',
      body: { contacts, updateMask: 'names,phoneNumbers,emailAddresses', readMask: 'names' },
    });
    for (const w of batch) if (contacts[w.resourceName]) { await link(w, w.resourceName, true); changed += 1; }
  }

  const parts = [
    added ? `${added} added` : '',
    changed ? `${changed} updated` : '',
    matched ? `${matched} already in Google` : '',
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'Up to date';
}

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

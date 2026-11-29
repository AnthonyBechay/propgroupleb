/**
 * Storage migration — Phases 3 to 6 of STORAGE-MIGRATION.md (workspace root).
 *
 * Moves every file the two websites use into one readable layout in the main
 * bucket, and points the databases at the new copies:
 *
 *   properties/<PG-ref>_<slug>/photos/…            property photos
 *   properties/<PG-ref>_<slug>/unit-photos/…       unit photos
 *   properties/<PG-ref>_<slug>/videos/…            videos
 *   properties/<PG-ref>_<slug>/documents/<type>/…  documents
 *   properties/_unlinked/…                         a property photo sent in a chat
 *                                                  whose property no longer uses it
 *   site/propgrouplb/<section>/…                   back-office site media
 *   site/propgrp/<section>/…                       propgrp.com site media
 *   submissions/<yyyy-mm>/…                        owner submissions
 *   chats/<channel>/p-<hash>/<yyyy-mm>/…           chat media; private bucket when
 *                                                  R2_PRIVATE_BUCKET_NAME is set.
 *                                                  The phone number leaves the key.
 *   _index/catalogue.csv, _index/README.txt        what each folder is
 *
 * The folder rule must stay identical to propertyFolder() in
 * apps/backend/src/services/upload.service.ts, which names new uploads.
 *
 * SAFE BY CONSTRUCTION
 *   - Default is a dry run: it writes the plan and changes nothing.
 *   - --apply COPIES files (never moves). The database is changed only for a
 *     file whose copy succeeded, and only if the row still holds the value that
 *     was read (a concurrent edit wins). Old files stay where they are, so
 *     every old link keeps working. Re-running is safe: finished copies are
 *     skipped and rewritten rows no longer match.
 *   - Rows are rewritten with plain SQL, so `updatedAt` does not move and the
 *     storefronts' "last modified" order is unchanged.
 *   - The old → new map is saved (SystemSetting `storage_moves_v1`); the file
 *     proxy redirects old /api/files/<key> links with it.
 *   - --trash-old is a separate, later step. It moves the old copies, and files
 *     nothing references, to `_trash/<date>/…` in the main bucket (add an R2
 *     lifecycle rule to empty `_trash/` after 30 days). It never touches the
 *     legacy bucket: that one is deleted as a whole in Cloudflare when ready.
 *
 * USAGE (inside the propgroupleb backend container — see STORAGE-MIGRATION.md
 * for the one-paste version that fills in the Georgia credentials):
 *
 *   npx tsx scripts/storage-migrate.ts                 # dry run → plan.csv
 *   npx tsx scripts/storage-migrate.ts --apply         # copy + rewrite
 *   npx tsx scripts/storage-migrate.ts --trash-old     # later: clean up
 *
 * ENVIRONMENT
 *   DATABASE_URL                back office (required)
 *   GEORGIA_DATABASE_URL        propgrp.com — its site media (required for
 *                               --apply and --trash-old)
 *   R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY   main bucket
 *   R2_BUCKET_NAME              main bucket (default propgroupleb)
 *   R2_PUBLIC_URL               its CDN (default https://assets.propgrouplb.com)
 *   R2_PRIVATE_BUCKET_NAME      optional private bucket for chat media
 *   LEGACY_BUCKET_NAME          default propgroup
 *   LEGACY_R2_ACCESS_KEY_ID / LEGACY_R2_SECRET_ACCESS_KEY  a token that can read
 *                               the legacy bucket (the propgrp.com app's)
 *   API_URL                     this backend, for private (proxy) URLs
 *   MIGRATE_OUT                 output folder (default /tmp/storage-migrate)
 */

import { PrismaClient } from '@prisma/client';
import {
  S3Client,
  ListObjectsV2Command,
  CopyObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

/* eslint-disable @typescript-eslint/no-explicit-any */

// ── Configuration ────────────────────────────────────────────────────────────

const APPLY = process.argv.includes('--apply');
const TRASH = process.argv.includes('--trash-old');
const OUT = process.env.MIGRATE_OUT || '/tmp/storage-migrate';

const MAIN = process.env.R2_BUCKET_NAME || 'propgroupleb';
const PRIVATE = process.env.R2_PRIVATE_BUCKET_NAME || '';
const LEGACY = process.env.LEGACY_BUCKET_NAME || 'propgroup';
const CDN = https(process.env.R2_PUBLIC_URL || 'assets.propgrouplb.com');
const PROXY = `${https((process.env.API_URL || 'api.propgrouplb.com').replace(/\/api\/?$/, ''))}/api/files`;
const MOVES_KEY = 'storage_moves_v1';
const TODAY = new Date().toISOString().slice(0, 10);

function https(v: string): string {
  let s = v.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  return s;
}

// ── Layout rules (keep in step with services/upload.service.ts) ─────────────

function sanitize(str: string): string {
  return str.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').substring(0, 60);
}

interface Owner { id: string; ref: string | null; slug: string | null; title: string }

function propertyFolder(o: Owner): string {
  return `properties/${o.ref || o.id}_${sanitize(o.slug || o.title) || 'property'}`;
}

const isChatKey = (k: string) => k.startsWith('chats/');

/** New key for a chat file: same channel and month, the person hashed. */
function chatKey(oldKey: string): string {
  const [, channel = 'unknown', person = 'unknown', month = 'undated', ...rest] = oldKey.split('/');
  const file = rest.length ? rest.join('-') : month;
  const hashed = person.startsWith('p-') || person === 'unknown'
    ? person
    : `p-${createHash('sha256').update(person.replace(/[^A-Za-z0-9]/g, '')).digest('hex').slice(0, 12)}`;
  const m = /^\d{4}-\d{2}$/.test(month) ? month : 'undated';
  return `chats/${channel}/${hashed}/${m}/${file}`;
}

const basename = (k: string) => k.split('/').pop() || k;

// ── Types ────────────────────────────────────────────────────────────────────

type Field =
  | { table: 'buildings'; column: 'images' | 'videoUrl' }
  | { table: 'units'; column: 'images' }
  | { table: 'property_documents'; column: 'fileUrl' }
  | { table: 'property_submissions'; column: 'images' | 'videos' }
  | { table: 'chat_messages'; column: 'mediaUrl' }
  | { table: 'site_media'; column: 'url'; db: 'propgroupleb' | 'propgroup' };

/** One stored value that points at a file. */
interface Ref {
  field: Field;
  rowId: string;
  url: string;
  /** Destination this reference asks for if it is the first to claim the file. */
  wants: { bucket: string; key: string } | null;
  /** Lower = claims first (a building's photo beats a chat that sent it). */
  priority: number;
  /** For submissions: where an object's month comes from. */
  monthHint?: string;
}

interface Obj { bucket: string; key: string; size: number; lastModified: Date }

interface Move {
  from: { bucket: string; key: string };
  to: { bucket: string; key: string };
  size: number;
  reason: string;
  done?: boolean;
  error?: string;
}

// ── Small utilities ──────────────────────────────────────────────────────────

const log = (m: string) => process.stderr.write(`${m}\n`);

function csv(file: string, header: string[], rows: unknown[][]) {
  const cell = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  fs.writeFileSync(path.join(OUT, file), [header, ...rows].map((r) => r.map(cell).join(',')).join('\n') + '\n');
}

async function mapLimit<T>(items: T[], limit: number, fn: (t: T, i: number) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const n = i++;
        await fn(items[n], n);
      }
    })
  );
}

function client(id?: string, secret?: string) {
  return new S3Client({
    region: 'auto',
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: id || process.env.R2_ACCESS_KEY_ID || '',
      secretAccessKey: secret || process.env.R2_SECRET_ACCESS_KEY || '',
    },
  });
}

const mainClient = client();
const legacyClient = process.env.LEGACY_R2_ACCESS_KEY_ID
  ? client(process.env.LEGACY_R2_ACCESS_KEY_ID, process.env.LEGACY_R2_SECRET_ACCESS_KEY)
  : mainClient;
const clientFor = (bucket: string) => (bucket === LEGACY ? legacyClient : mainClient);

async function list(bucket: string): Promise<Map<string, Obj>> {
  const out = new Map<string, Obj>();
  let token: string | undefined;
  do {
    const page = await clientFor(bucket).send(
      new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token, MaxKeys: 1000 })
    );
    for (const o of page.Contents ?? []) {
      out.set(o.Key!, { bucket, key: o.Key!, size: o.Size ?? 0, lastModified: o.LastModified ?? new Date(0) });
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  log(`  ${bucket}: ${out.size} objects`);
  return out;
}

/**
 * Which bucket and key a stored URL means. `hint` is the bucket its host
 * names; the listings decide where the file actually is.
 */
function locate(url: string, buckets: Record<string, Map<string, Obj>>): { bucket: string; key: string } | null {
  let key: string | null = null;
  let hint: string | null = null;
  const m = url.match(/^https?:\/\/([^/]+)(\/.*)$/);
  if (m) {
    const host = m[1].toLowerCase();
    const p = decodeURIComponentSafe(m[2].split(/[?#]/)[0]);
    if (host === 'assets.propgrp.com') { key = p.slice(1); hint = LEGACY; }
    else if (host === new URL(CDN).host || host === 'assets.propgrouplb.com') { key = p.slice(1); hint = MAIN; }
    else if (p.startsWith('/api/files/') && /propgr/.test(host)) { key = p.slice('/api/files/'.length); }
    else if (/^pub-[a-f0-9]+\.r2\.dev$/.test(host)) { key = p.slice(1); }
    else return null; // an external link (YouTube, Unsplash, a developer's site)
  } else if (url.startsWith('/api/files/')) {
    key = decodeURIComponentSafe(url.slice('/api/files/'.length));
  } else if (/^[a-z_]+\/\S+\.[A-Za-z0-9]{2,5}$/.test(url)) {
    key = url;
  }
  if (!key) return null;
  const order = [hint, PRIVATE, MAIN, LEGACY].filter((b, i, a): b is string => !!b && a.indexOf(b) === i);
  for (const b of order) if (buckets[b]?.has(key)) return { bucket: b, key };
  return { bucket: hint || MAIN, key }; // missing everywhere — reported as broken
}

function decodeURIComponentSafe(s: string) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function urlFor(to: { bucket: string; key: string }): string {
  return to.bucket === PRIVATE || isChatKey(to.key) ? `${PROXY}/${to.key}` : `${CDN}/${to.key}`;
}

// ── 1. Read every stored file reference ──────────────────────────────────────

async function collect(lb: PrismaClient, ge: PrismaClient | null): Promise<{ refs: Ref[]; buildings: any[] }> {
  const refs: Ref[] = [];
  const buildings = await lb.building.findMany({
    select: {
      id: true, ref: true, slug: true, title: true, country: true, images: true, videoUrl: true,
      units: { select: { id: true, images: true } },
    },
  });
  const folderOf = new Map<string, string>();
  for (const b of buildings) {
    const folder = propertyFolder(b);
    folderOf.set(b.id, folder);
    for (const url of b.images) {
      refs.push({ field: { table: 'buildings', column: 'images' }, rowId: b.id, url, priority: 1,
        wants: { bucket: MAIN, key: `${folder}/photos/` } });
    }
    if (b.videoUrl) {
      refs.push({ field: { table: 'buildings', column: 'videoUrl' }, rowId: b.id, url: b.videoUrl, priority: 2,
        wants: { bucket: MAIN, key: `${folder}/videos/` } });
    }
    for (const u of b.units) {
      for (const url of u.images) {
        refs.push({ field: { table: 'units', column: 'images' }, rowId: u.id, url, priority: 3,
          wants: { bucket: MAIN, key: `${folder}/unit-photos/` } });
      }
    }
  }

  const docs = await lb.propertyDocument.findMany({ select: { id: true, buildingId: true, type: true, fileUrl: true } });
  for (const d of docs) {
    const folder = folderOf.get(d.buildingId);
    refs.push({ field: { table: 'property_documents', column: 'fileUrl' }, rowId: d.id, url: d.fileUrl, priority: 4,
      wants: folder ? { bucket: MAIN, key: `${folder}/documents/${sanitize(String(d.type)) || 'other'}/` } : null });
  }

  const media = await lb.siteMedia.findMany({ select: { id: true, section: true, url: true } });
  for (const s of media) {
    refs.push({ field: { table: 'site_media', column: 'url', db: 'propgroupleb' }, rowId: s.id, url: s.url, priority: 5,
      wants: { bucket: MAIN, key: `site/propgrouplb/${sanitize(s.section) || 'general'}/` } });
  }

  const subs = await lb.propertySubmission.findMany({ select: { id: true, images: true, videos: true, createdAt: true } });
  for (const s of subs) {
    const month = s.createdAt.toISOString().slice(0, 7);
    for (const column of ['images', 'videos'] as const) {
      for (const url of s[column]) {
        refs.push({ field: { table: 'property_submissions', column }, rowId: s.id, url, priority: 6, monthHint: month,
          wants: { bucket: MAIN, key: `submissions/${month}/` } });
      }
    }
  }

  const chats = await lb.chatMessage.findMany({ where: { mediaUrl: { not: null } }, select: { id: true, mediaUrl: true } });
  for (const c of chats) {
    // Chat files get their chat key (decided in plan()); a property photo the
    // assistant sent follows its property, else goes to properties/_unlinked.
    refs.push({ field: { table: 'chat_messages', column: 'mediaUrl' }, rowId: c.id, url: c.mediaUrl!, priority: 7,
      wants: { bucket: MAIN, key: 'properties/_unlinked/' } });
  }

  if (ge) {
    const geMedia: Array<{ id: string; section: string; url: string }> =
      await ge.$queryRawUnsafe(`SELECT id, section, url FROM site_media`);
    for (const s of geMedia) {
      refs.push({ field: { table: 'site_media', column: 'url', db: 'propgroup' }, rowId: s.id, url: s.url, priority: 5,
        wants: { bucket: MAIN, key: `site/propgrp/${sanitize(s.section) || 'general'}/` } });
    }
  }
  return { refs, buildings };
}

// ── 2. Decide where every file goes ──────────────────────────────────────────

/**
 * One destination per source file. The highest-priority reference decides it
 * (a building's photo, before a unit or a chat that reused the same file).
 * Chat files always get their chat key. Returns the moves and, per
 * reference, the URL it should hold afterwards (or why it can't).
 */
export function plan(refs: Ref[], buckets: Record<string, Map<string, Obj>>) {
  const located = refs.map((r) => ({ r, at: locate(r.url, buckets) }));
  const sorted = [...located].sort((a, b) => a.r.priority - b.r.priority);
  const dest = new Map<string, { bucket: string; key: string; reason: string }>(); // "bucket\0key" → to
  const taken = new Set<string>();
  const broken: typeof located = [];

  for (const { r, at } of sorted) {
    if (!at) continue; // external URL
    const src = `${at.bucket}\u0000${at.key}`;
    if (!buckets[at.bucket]?.has(at.key)) { broken.push({ r, at }); continue; }
    if (dest.has(src)) continue;
    let to: { bucket: string; key: string };
    if (isChatKey(at.key)) to = { bucket: PRIVATE || MAIN, key: chatKey(at.key) };
    else if (!r.wants) continue;
    else to = { bucket: r.wants.bucket, key: r.wants.key + basename(at.key) };
    // Never two sources on one destination.
    let n = 2;
    const base = to.key;
    while (taken.has(`${to.bucket}\u0000${to.key}`) && !(to.bucket === at.bucket && to.key === at.key)) {
      to = { ...to, key: base.replace(/(\.[^./]+)?$/, (ext) => `-${n}${ext}`) };
      n++;
    }
    taken.add(`${to.bucket}\u0000${to.key}`);
    dest.set(src, { ...to, reason: `${r.field.table}.${r.field.column}` });
  }

  const moves: Move[] = [];
  /** URLs of files already where they belong — the row may still need its URL updated. */
  const inPlace = new Set<string>();
  for (const [src, to] of dest) {
    const [bucket, key] = src.split('\u0000');
    if (bucket === to.bucket && key === to.key) { inPlace.add(urlFor(to)); continue; }
    moves.push({ from: { bucket, key }, to: { bucket: to.bucket, key: to.key }, size: buckets[bucket].get(key)!.size, reason: to.reason });
  }
  const newUrl = (r: Ref): string | null => {
    const at = locate(r.url, buckets);
    if (!at) return null;
    const to = dest.get(`${at.bucket}\u0000${at.key}`);
    if (!to) return null;
    const u = urlFor(to);
    return u === r.url ? null : u;
  };
  return { moves, newUrl, broken, inPlace };
}

// ── 3. Copy ──────────────────────────────────────────────────────────────────

async function copy(m: Move, existing: Record<string, Map<string, Obj>>): Promise<void> {
  const have = existing[m.to.bucket]?.get(m.to.key);
  if (have && have.size === m.size) { m.done = true; return; } // finished on an earlier run

  const head = await clientFor(m.from.bucket).send(new HeadObjectCommand({ Bucket: m.from.bucket, Key: m.from.key }));
  const meta = {
    ContentType: head.ContentType,
    ContentDisposition: head.ContentDisposition,
    CacheControl: m.to.bucket === PRIVATE || isChatKey(m.to.key) ? 'private, max-age=3600' : 'public, max-age=31536000, immutable',
  };
  if (clientFor(m.from.bucket) === clientFor(m.to.bucket)) {
    // Same credentials: server-side copy, nothing downloaded.
    await mainClient.send(new CopyObjectCommand({
      Bucket: m.to.bucket, Key: m.to.key, CopySource: encodeURI(`${m.from.bucket}/${m.from.key}`),
      MetadataDirective: 'REPLACE', ...meta,
    }));
  } else {
    // Legacy bucket on another token: stream through this process.
    const obj = await legacyClient.send(new GetObjectCommand({ Bucket: m.from.bucket, Key: m.from.key }));
    const body = Buffer.from(await (obj.Body as any).transformToByteArray());
    await mainClient.send(new PutObjectCommand({ Bucket: m.to.bucket, Key: m.to.key, Body: body, ...meta }));
  }
  const check = await mainClient.send(new HeadObjectCommand({ Bucket: m.to.bucket, Key: m.to.key }));
  if ((check.ContentLength ?? -1) !== m.size) throw new Error(`size mismatch after copy (${check.ContentLength} ≠ ${m.size})`);
  m.done = true;
}

// ── 4. Rewrite the databases ─────────────────────────────────────────────────

async function rewrite(lb: PrismaClient, ge: PrismaClient | null, refs: Ref[], newUrl: (r: Ref) => string | null, copied: Set<string>) {
  // Group per row + column so array columns are written once.
  const groups = new Map<string, { field: Field; rowId: string }>();
  for (const r of refs) groups.set(`${r.field.table}.${r.field.column}.${(r.field as any).db ?? ''}.${r.rowId}`, { field: r.field, rowId: r.rowId });

  let rows = 0;
  let skipped = 0;
  const ok = (url: string | null) => url !== null && copied.has(url);

  for (const { field, rowId } of groups.values()) {
    const db = (field as any).db === 'propgroup' ? ge : lb;
    if (!db) continue;
    const t = `"${field.table}"`;
    const c = `"${field.column}"`;
    const cur: any[] = await db.$queryRawUnsafe(`SELECT ${c} AS v FROM ${t} WHERE id = $1`, rowId);
    if (!cur.length) continue;
    const before = cur[0].v;
    const swap = (u: string) => {
      const r = refs.find((x) => x.rowId === rowId && x.field.table === field.table && x.field.column === field.column && x.url === u);
      const n = r ? newUrl(r) : null;
      return ok(n) ? n! : u;
    };
    let after: any;
    if (Array.isArray(before)) after = before.map((u: string) => swap(u));
    else if (typeof before === 'string') after = swap(before);
    else continue;
    if (JSON.stringify(after) === JSON.stringify(before)) continue;

    // Only if the row still holds what was read; plain SQL so updatedAt stays.
    const n = Array.isArray(before)
      ? await db.$executeRawUnsafe(`UPDATE ${t} SET ${c} = $1::text[] WHERE id = $2 AND ${c} = $3::text[]`, after, rowId, before)
      : await db.$executeRawUnsafe(`UPDATE ${t} SET ${c} = $1 WHERE id = $2 AND ${c} = $3`, after, rowId, before);
    if (n) rows++;
    else skipped++;
  }
  log(`  rows rewritten: ${rows}${skipped ? `, ${skipped} skipped (edited meanwhile — run again)` : ''}`);
}

// ── 5. Index files in the bucket ─────────────────────────────────────────────

async function writeIndex(buildings: any[]) {
  const header = ['reference', 'title', 'country', 'folder', 'public_folder_url'];
  const rows = buildings
    .map((b) => [b.ref ?? '', b.title, b.country, propertyFolder(b), `${CDN}/${propertyFolder(b)}/`])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0]), undefined, { numeric: true }));
  const csvBody = [header, ...rows]
    .map((r) => r.map((v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v))).join(','))
    .join('\n') + '\n';
  const readme = `PropGroup media bucket — layout (generated ${new Date().toISOString()})

properties/<PG-ref>_<slug>/     one folder per property, named by its reference code
  photos/                       property photos (the first in the admin is the cover)
  unit-photos/                  photos of individual units
  videos/
  documents/<type>/             brochures, floor plans, contracts…
properties/_staging/            uploads on a property not saved yet (emptied after 30 days)
properties/_unlinked/           property photos sent in chats, no longer on a property
site/propgrouplb/…              propgrouplb.com logos and site images
site/propgrp/…                  propgrp.com logos and site images
submissions/<yyyy-mm>/          photos and videos from owner submissions
chats/                          chat media (moved to the private bucket when one exists)
_index/catalogue.csv            every property: reference, title, country, folder
_trash/<date>/                  removed files, deleted automatically after 30 days

The reference code (PG-1042) is the one shown in the admin and quoted by clients.
A folder keeps its name when a property is renamed.
`;
  for (const [key, body, type] of [
    ['_index/catalogue.csv', csvBody, 'text/csv; charset=utf-8'],
    ['_index/README.txt', readme, 'text/plain; charset=utf-8'],
  ] as const) {
    await mainClient.send(new PutObjectCommand({ Bucket: MAIN, Key: key, Body: body, ContentType: type, CacheControl: 'no-cache' }));
  }
  log(`  wrote _index/catalogue.csv (${rows.length} properties) and _index/README.txt`);
}

// ── 6. Trash ─────────────────────────────────────────────────────────────────

async function trash(lb: PrismaClient, ge: PrismaClient, buckets: Record<string, Map<string, Obj>>) {
  // What is still referenced, read fresh. Anything else in the main bucket
  // (outside the reserved folders, and older than a day) goes to _trash/.
  const { refs } = await collect(lb, ge);
  const used = new Set<string>();
  for (const r of refs) {
    const at = locate(r.url, buckets);
    if (at) used.add(`${at.bucket}\u0000${at.key}`);
  }
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  const keep = (k: string) => k.startsWith('_index/') || k.startsWith('_trash/') || k.startsWith('properties/_staging/');
  const victims: Obj[] = [];
  for (const b of [MAIN, PRIVATE].filter(Boolean)) {
    for (const o of buckets[b]?.values() ?? []) {
      if (keep(o.key) || used.has(`${b}\u0000${o.key}`) || o.lastModified.getTime() > dayAgo) continue;
      victims.push(o);
    }
  }
  const mb = victims.reduce((s, o) => s + o.size, 0) / 1e6;
  log(`  ${victims.length} unreferenced files (${mb.toFixed(1)} MB) → _trash/${TODAY}/`);
  // Chat media is trashed inside the private bucket when there is one, so a
  // removed chat file never lands somewhere public.
  const trashBucket = (o: Obj) => (PRIVATE && (o.bucket === PRIVATE || isChatKey(o.key)) ? PRIVATE : MAIN);
  const trashKey = (o: Obj) => `_trash/${TODAY}/${o.bucket}/${o.key}`;
  csv('trash.csv', ['bucket', 'key', 'size', 'trash_bucket', 'trash_key'],
    victims.map((o) => [o.bucket, o.key, o.size, trashBucket(o), trashKey(o)]));
  if (!APPLY && !process.argv.includes('--yes')) {
    log('  (listed in trash.csv — nothing moved. Re-run with --trash-old --yes to move them.)');
    return;
  }
  let moved = 0;
  await mapLimit(victims, 8, async (o) => {
    try {
      await mainClient.send(new CopyObjectCommand({
        Bucket: trashBucket(o), Key: trashKey(o), CopySource: encodeURI(`${o.bucket}/${o.key}`),
      }));
      await mainClient.send(new DeleteObjectCommand({ Bucket: o.bucket, Key: o.key }));
      moved++;
    } catch (err: any) {
      log(`    failed ${o.bucket}/${o.key}: ${err?.message ?? err}`);
    }
  });
  log(`  moved ${moved} to _trash/${TODAY}/`);
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  if ((APPLY || TRASH) && !process.env.GEORGIA_DATABASE_URL) {
    throw new Error('GEORGIA_DATABASE_URL is required for --apply / --trash-old (propgrp.com site media lives there)');
  }
  fs.mkdirSync(OUT, { recursive: true });
  const lb = new PrismaClient();
  const ge = process.env.GEORGIA_DATABASE_URL
    ? new PrismaClient({ datasources: { db: { url: process.env.GEORGIA_DATABASE_URL } } })
    : null;

  try {
    log(`Mode: ${TRASH ? 'trash-old' : APPLY ? 'APPLY' : 'dry run'}  ·  main ${MAIN}  ·  private ${PRIVATE || '(none)'}  ·  legacy ${LEGACY}`);
    log('Listing buckets');
    const buckets: Record<string, Map<string, Obj>> = {};
    for (const b of [MAIN, PRIVATE, LEGACY].filter(Boolean)) buckets[b] = await list(b);

    if (TRASH) {
      await trash(lb, ge!, buckets);
      await writeIndex((await collect(lb, ge)).buildings);
      return;
    }

    log('Reading references');
    const { refs, buildings } = await collect(lb, ge);
    log(`  ${refs.length} file references`);

    const { moves, newUrl, broken, inPlace } = plan(refs, buckets);
    const bytes = moves.reduce((s, m) => s + m.size, 0);
    csv('plan.csv', ['from_bucket', 'from_key', 'to_bucket', 'to_key', 'size', 'decided_by'],
      moves.map((m) => [m.from.bucket, m.from.key, m.to.bucket, m.to.key, m.size, m.reason]));
    csv('broken.csv', ['table', 'column', 'row_id', 'url'],
      broken.map(({ r }) => [r.field.table, r.field.column, r.rowId, r.url]));
    const byFolder: Record<string, number> = {};
    for (const m of moves) {
      const top = m.to.key.startsWith('properties/') && !m.to.key.startsWith('properties/_')
        ? `${m.to.bucket}:properties/<PG-ref>_<slug>/${m.to.key.split('/')[2]}`
        : `${m.to.bucket}:${m.to.key.split('/').slice(0, 2).join('/')}`;
      byFolder[top] = (byFolder[top] ?? 0) + 1;
    }
    const summary = {
      mode: APPLY ? 'apply' : 'dry-run',
      references: refs.length,
      filesToCopy: moves.length,
      sizeMB: +(bytes / 1e6).toFixed(1),
      fromBucket: moves.reduce((a: Record<string, number>, m) => ((a[m.from.bucket] = (a[m.from.bucket] ?? 0) + 1), a), {}),
      toFolder: Object.fromEntries(Object.entries(byFolder).sort((a, b) => b[1] - a[1])),
      brokenReferences: broken.length,
    };
    log(JSON.stringify(summary, null, 2));
    if (!APPLY) {
      log(`\nDry run. Plan in ${OUT}/plan.csv, broken links in ${OUT}/broken.csv. Nothing changed.`);
      return;
    }

    log(`Copying ${moves.length} files (${summary.sizeMB} MB)`);
    let n = 0;
    await mapLimit(moves, 6, async (m) => {
      try {
        await copy(m, buckets);
      } catch (err: any) {
        m.error = err?.message ?? String(err);
        log(`    failed ${m.from.bucket}/${m.from.key}: ${m.error}`);
      }
      if (++n % 100 === 0) log(`    ${n}/${moves.length}`);
    });
    const failed = moves.filter((m) => !m.done);
    log(`  copied ${moves.length - failed.length}, failed ${failed.length}`);

    // Only URLs whose file is now really at the destination get written.
    const copied = new Set<string>(inPlace);
    for (const m of moves) if (m.done) copied.add(urlFor(m.to));

    log('Rewriting databases');
    await rewrite(lb, ge, refs, newUrl, copied);

    // Old → new, for the file proxy's redirects. Merged with earlier runs.
    const prev = await lb.systemSetting.findUnique({ where: { key: MOVES_KEY } });
    const map: Record<string, string> = { ...((prev?.value as Record<string, string>) ?? {}) };
    for (const m of moves) if (m.done) map[m.from.key] = urlFor(m.to);
    await lb.systemSetting.upsert({
      where: { key: MOVES_KEY },
      create: { key: MOVES_KEY, value: map, category: 'storage', description: 'Old R2 key → new file URL (storage migration). Read by /api/files to redirect old links.' },
      update: { value: map },
    });
    log(`  redirect map: ${Object.keys(map).length} entries`);

    await writeIndex(buildings);
    // Old public address → new, in the shape Cloudflare's Bulk Redirects import
    // takes, for old CDN links once the old copies are gone.
    const oldCdn = (b: string) => (b === LEGACY ? 'https://assets.propgrp.com' : b === MAIN ? CDN : null);
    csv('redirects.csv', ['source_url', 'target_url', 'status_code'],
      moves.filter((m) => m.done && oldCdn(m.from.bucket) && !isChatKey(m.from.key))
        .map((m) => [`${oldCdn(m.from.bucket)}/${m.from.key}`, urlFor(m.to), 301]));
    csv('result.csv', ['from_bucket', 'from_key', 'to_bucket', 'to_key', 'status'],
      moves.map((m) => [m.from.bucket, m.from.key, m.to.bucket, m.to.key, m.done ? 'copied' : `failed: ${m.error}`]));
    log(`\nDone. ${OUT}/result.csv lists every file. Old copies are untouched; run --trash-old once the sites look right.`);
  } finally {
    await lb.$disconnect();
    await ge?.$disconnect();
  }
}

main().catch((err) => {
  log(`storage-migrate failed: ${err?.stack ?? err}`);
  process.exit(1);
});

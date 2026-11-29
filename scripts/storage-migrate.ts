/**
 * Storage migration (STORAGE-MIGRATION.md at the workspace root): copy every
 * file the two websites use out of the old buckets into a fresh pair, in one
 * readable layout, and point both databases at the copies.
 *
 *   FROM  propgroupleb  (assets.propgrouplb.com)   the back office's bucket
 *         propgroup     (assets.propgrp.com)       the old Georgia bucket
 *   TO    propgroup-data          (media.propgrouplb.com)   everything public
 *         propgroup-data-private  (no domain)               chat media
 *
 * Layout in propgroup-data:
 *
 *   properties/<PG-ref>_<slug>/photos/…            property photos
 *   properties/<PG-ref>_<slug>/unit-photos/…       unit photos
 *   properties/<PG-ref>_<slug>/videos/…            videos (large ones re-encoded)
 *   properties/<PG-ref>_<slug>/documents/<type>/…  documents
 *   properties/_unlinked/…                         a property photo sent in a chat
 *                                                  whose property no longer uses it
 *   site/propgrouplb/<section>/…                   back-office site media
 *   site/propgrp/<section>/…                       propgrp.com site media
 *   submissions/<yyyy-mm>/…                        owner submissions
 *   _index/catalogue.csv, _index/README.txt        what each folder is
 *
 * and in propgroup-data-private:  chats/<channel>/p-<hash>/<yyyy-mm>/…
 * (the client's phone number leaves the key).
 *
 * Only files something references are copied, so leftovers stay behind with
 * the old buckets. The folder rule must match propertyFolder() in
 * apps/backend/src/services/upload.service.ts, which names new uploads.
 *
 * THREE STEPS, EACH UNDOABLE
 *   (none)      dry run: plan.csv, nothing changes.
 *   --copy      copies files into the new buckets. The databases are not
 *               touched, so both websites keep reading the old buckets.
 *   --apply     copies anything left, then points the database rows at the new
 *               copies. From here the websites read the new bucket.
 *   --rollback  puts every row --apply changed back to its old value. Files
 *               are not deleted; the old buckets were never written to.
 *
 * WHY IT CANNOT BREAK THE SITES
 *   - Old buckets are only ever read.
 *   - A database row changes only after its file's copy is verified, and only
 *     if the row still holds what was read (a concurrent edit wins).
 *   - Rows are rewritten with plain SQL: `updatedAt` stays, so the storefronts'
 *     "last modified" order does not change.
 *   - Re-runnable: copies already made are skipped; rows already pointing at
 *     the new bucket are left alone. Run it again after switching the apps to
 *     pick up anything uploaded in between.
 *   - Old key → new URL is saved (SystemSetting `storage_moves_v1`); the file
 *     proxy redirects old /api/files/<key> links with it.
 *
 * USAGE — inside the propgroupleb backend container (STORAGE-MIGRATION.md has
 * the one-paste runner that fills in the Georgia credentials):
 *
 *   npx tsx scripts/storage-migrate.ts             dry run
 *   npx tsx scripts/storage-migrate.ts --copy      copy only (sites unaffected)
 *   npx tsx scripts/storage-migrate.ts --apply     copy the rest + switch the databases
 *   npx tsx scripts/storage-migrate.ts --rollback  switch the databases back
 *   add --no-video to skip re-encoding videos
 *
 * ENVIRONMENT
 *   DATABASE_URL, GEORGIA_DATABASE_URL            both databases
 *   R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY
 *                       a token that can read propgroupleb and write both new buckets
 *   LEGACY_R2_ACCESS_KEY_ID / LEGACY_R2_SECRET_ACCESS_KEY
 *                       a token that can read the old Georgia bucket
 *   MIGRATE_SOURCE_BUCKET   default propgroupleb
 *   LEGACY_BUCKET_NAME      default propgroup
 *   MIGRATE_TARGET_BUCKET   default propgroup-data
 *   MIGRATE_TARGET_PRIVATE  default propgroup-data-private
 *   MIGRATE_TARGET_URL      default https://media.propgrouplb.com
 *   API_URL                 default https://api.propgrouplb.com (chat media URLs)
 *   MIGRATE_OUT             default /tmp/storage-migrate
 */

import { PrismaClient } from '@prisma/client';
import {
  S3Client,
  ListObjectsV2Command,
  CopyObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

/* eslint-disable @typescript-eslint/no-explicit-any */

// ── Configuration ────────────────────────────────────────────────────────────

const APPLY = process.argv.includes('--apply');
const COPY_ONLY = process.argv.includes('--copy') && !APPLY;
const ROLLBACK = process.argv.includes('--rollback');
const ROLLBACK_KEY = 'storage_rollback_v1';
const NO_VIDEO = process.argv.includes('--no-video');
const OUT = process.env.MIGRATE_OUT || '/tmp/storage-migrate';

const OLD_MAIN = process.env.MIGRATE_SOURCE_BUCKET || 'propgroupleb';
const LEGACY = process.env.LEGACY_BUCKET_NAME || 'propgroup';
const TARGET = process.env.MIGRATE_TARGET_BUCKET || 'propgroup-data';
const TARGET_PRIVATE = process.env.MIGRATE_TARGET_PRIVATE || 'propgroup-data-private';
const CDN = https(process.env.MIGRATE_TARGET_URL || 'media.propgrouplb.com');
const PROXY = `${https((process.env.API_URL || 'api.propgrouplb.com').replace(/\/api\/?$/, ''))}/api/files`;
const MOVES_KEY = 'storage_moves_v1';

/** Videos above this are re-encoded (720p H.264, as new uploads are). */
const VIDEO_RECOMPRESS_BYTES = 20 * 1024 * 1024;
/** …and the re-encode is kept only if it saves at least this much. */
const VIDEO_MIN_SAVING = 0.25;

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
const isVideoKey = (k: string) => /\.(mp4|mov|m4v|webm|avi|mkv)$/i.test(k);
const basename = (k: string) => k.split('/').pop() || k;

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

// ── Types ────────────────────────────────────────────────────────────────────

type Field =
  | { table: 'buildings'; column: 'images' | 'videoUrl' }
  | { table: 'units'; column: 'images' }
  | { table: 'property_documents'; column: 'fileUrl' }
  | { table: 'property_submissions'; column: 'images' | 'videos' }
  | { table: 'chat_messages'; column: 'mediaUrl' }
  | { table: 'site_media'; column: 'url'; db: 'propgroupleb' | 'propgroup' };

/** One stored value that points at a file. */
export interface Ref {
  field: Field;
  rowId: string;
  url: string;
  /** Folder (ending in /) this reference asks for if it is the first to claim the file. */
  wants: string | null;
  /** Lower claims first: a building's photo beats a chat that sent it. */
  priority: number;
}

export interface Obj { bucket: string; key: string; size: number }
type Loc = { bucket: string; key: string };

interface Move {
  from: Loc;
  to: Loc;
  size: number;
  reason: string;
  recompress: boolean;
  done?: boolean;
  newSize?: number;
  error?: string;
}

// ── Utilities ────────────────────────────────────────────────────────────────

const log = (m: string) => process.stderr.write(`${m}\n`);

function csv(file: string, header: string[], rows: unknown[][]) {
  const cell = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  fs.writeFileSync(path.join(OUT, file), [header, ...rows].map((r) => r.map(cell).join(',')).join('\n') + '\n');
}

async function mapLimit<T>(items: T[], limit: number, fn: (t: T) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) await fn(items[i++]);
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
  try {
    do {
      const page = await clientFor(bucket).send(
        new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token, MaxKeys: 1000 })
      );
      for (const o of page.Contents ?? []) out.set(o.Key!, { bucket, key: o.Key!, size: o.Size ?? 0 });
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  } catch (err: any) {
    throw new Error(
      `Cannot list bucket "${bucket}" (${err?.name ?? 'error'}: ${err?.message ?? err}). ` +
        `Check that it exists and that the R2 token used for it may read${bucket === TARGET || bucket === TARGET_PRIVATE ? ' and write' : ''} it.`
    );
  }
  log(`  ${bucket}: ${out.size} objects`);
  return out;
}

function decode(s: string) {
  try { return decodeURIComponent(s); } catch { return s; }
}

/**
 * Which bucket and key a stored URL means. The host gives a first guess; the
 * listings decide where the file really is. Null for external links.
 */
export function locate(url: string, buckets: Record<string, Map<string, Obj>>): Loc | null {
  let key: string | null = null;
  let hint: string | null = null;
  const m = url.match(/^https?:\/\/([^/]+)(\/.*)$/);
  if (m) {
    const host = m[1].toLowerCase();
    const p = decode(m[2].split(/[?#]/)[0]);
    if (host === new URL(CDN).host) { key = p.slice(1); hint = TARGET; }
    else if (host === 'assets.propgrouplb.com') { key = p.slice(1); hint = OLD_MAIN; }
    else if (host === 'assets.propgrp.com') { key = p.slice(1); hint = LEGACY; }
    else if (p.startsWith('/api/files/') && /propgr/.test(host)) key = p.slice('/api/files/'.length);
    else if (/^pub-[a-f0-9]+\.r2\.dev$/.test(host)) key = p.slice(1);
    else return null;
  } else if (url.startsWith('/api/files/')) {
    key = decode(url.slice('/api/files/'.length));
  } else if (/^[a-z_]+\/\S+\.[A-Za-z0-9]{2,5}$/.test(url)) {
    key = url;
  }
  if (!key) return null;
  const order = [hint, TARGET_PRIVATE, TARGET, OLD_MAIN, LEGACY].filter((b, i, a): b is string => !!b && a.indexOf(b) === i);
  for (const b of order) if (buckets[b]?.has(key)) return { bucket: b, key };
  return { bucket: hint || OLD_MAIN, key }; // in no bucket: reported as broken
}

function urlFor(to: Loc): string {
  return to.bucket === TARGET_PRIVATE ? `${PROXY}/${to.key}` : `${CDN}/${to.key}`;
}

// ── 1. Every stored file reference ───────────────────────────────────────────

async function collect(lb: PrismaClient, ge: PrismaClient | null) {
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
    for (const url of b.images) refs.push({ field: { table: 'buildings', column: 'images' }, rowId: b.id, url, priority: 1, wants: `${folder}/photos/` });
    if (b.videoUrl) refs.push({ field: { table: 'buildings', column: 'videoUrl' }, rowId: b.id, url: b.videoUrl, priority: 2, wants: `${folder}/videos/` });
    for (const u of b.units) {
      for (const url of u.images) refs.push({ field: { table: 'units', column: 'images' }, rowId: u.id, url, priority: 3, wants: `${folder}/unit-photos/` });
    }
  }

  for (const d of await lb.propertyDocument.findMany({ select: { id: true, buildingId: true, type: true, fileUrl: true } })) {
    const folder = folderOf.get(d.buildingId);
    refs.push({ field: { table: 'property_documents', column: 'fileUrl' }, rowId: d.id, url: d.fileUrl, priority: 4,
      wants: folder ? `${folder}/documents/${sanitize(String(d.type)) || 'other'}/` : 'properties/_unlinked/' });
  }

  for (const s of await lb.siteMedia.findMany({ select: { id: true, section: true, url: true } })) {
    refs.push({ field: { table: 'site_media', column: 'url', db: 'propgroupleb' }, rowId: s.id, url: s.url, priority: 5,
      wants: `site/propgrouplb/${sanitize(s.section) || 'general'}/` });
  }

  for (const s of await lb.propertySubmission.findMany({ select: { id: true, images: true, videos: true, createdAt: true } })) {
    const month = s.createdAt.toISOString().slice(0, 7);
    for (const column of ['images', 'videos'] as const) {
      for (const url of s[column]) {
        refs.push({ field: { table: 'property_submissions', column }, rowId: s.id, url, priority: 6, wants: `submissions/${month}/` });
      }
    }
  }

  // Chat files get their chat key in plan(); a property photo the assistant
  // sent follows its property, else lands in properties/_unlinked.
  for (const c of await lb.chatMessage.findMany({ where: { mediaUrl: { not: null } }, select: { id: true, mediaUrl: true } })) {
    refs.push({ field: { table: 'chat_messages', column: 'mediaUrl' }, rowId: c.id, url: c.mediaUrl!, priority: 7, wants: 'properties/_unlinked/' });
  }

  if (ge) {
    const rows: Array<{ id: string; section: string; url: string }> = await ge.$queryRawUnsafe(`SELECT id, section, url FROM site_media`);
    for (const s of rows) {
      refs.push({ field: { table: 'site_media', column: 'url', db: 'propgroup' }, rowId: s.id, url: s.url, priority: 5,
        wants: `site/propgrp/${sanitize(s.section) || 'general'}/` });
    }
  }
  return { refs, buildings };
}

// ── 2. Where each file goes ──────────────────────────────────────────────────

/**
 * One destination per source file, decided by its highest-priority reference.
 * A file already in a new bucket stays where it is (a re-run, or an upload made
 * after the apps were switched).
 */
export function plan(refs: Ref[], buckets: Record<string, Map<string, Obj>>) {
  const sorted = [...refs].sort((a, b) => a.priority - b.priority);
  const dest = new Map<string, Loc & { reason: string }>();
  const taken = new Set<string>();
  const broken: Ref[] = [];

  for (const r of sorted) {
    const at = locate(r.url, buckets);
    if (!at) continue; // external link
    if (!buckets[at.bucket]?.has(at.key)) { broken.push(r); continue; }
    const src = `${at.bucket}\u0000${at.key}`;
    if (dest.has(src)) continue;

    let to: Loc;
    if (at.bucket === TARGET || at.bucket === TARGET_PRIVATE) to = at; // already moved
    else if (isChatKey(at.key)) to = { bucket: TARGET_PRIVATE, key: chatKey(at.key) };
    else if (r.wants) to = { bucket: TARGET, key: r.wants + basename(at.key) };
    else continue;

    // Never two sources on one destination.
    const base = to.key;
    for (let n = 2; taken.has(`${to.bucket}\u0000${to.key}`) && to !== at; n++) {
      to = { ...to, key: base.replace(/(\.[^./]+)?$/, (ext) => `-${n}${ext}`) };
    }
    taken.add(`${to.bucket}\u0000${to.key}`);
    dest.set(src, { ...to, reason: `${r.field.table}.${r.field.column}` });
  }

  const moves: Move[] = [];
  for (const [src, to] of dest) {
    const [bucket, key] = src.split('\u0000');
    if (bucket === to.bucket && key === to.key) continue;
    const size = buckets[bucket].get(key)!.size;
    moves.push({
      from: { bucket, key }, to: { bucket: to.bucket, key: to.key }, size, reason: to.reason,
      recompress: !NO_VIDEO && isVideoKey(key) && to.bucket === TARGET && size > VIDEO_RECOMPRESS_BYTES,
    });
  }

  /** The URL a reference should hold once its file is in place (null = leave it). */
  const newUrl = (r: Ref): string | null => {
    const at = locate(r.url, buckets);
    if (!at) return null;
    const to = dest.get(`${at.bucket}\u0000${at.key}`);
    if (!to) return null;
    const u = urlFor(to);
    return u === r.url ? null : u;
  };
  /** Destinations that need no copy (already in a new bucket). */
  const inPlace = new Set<string>();
  for (const [src, to] of dest) if (src === `${to.bucket}\u0000${to.key}`) inPlace.add(urlFor(to));
  return { moves, newUrl, broken, inPlace };
}

// ── 3. Copy ──────────────────────────────────────────────────────────────────

let compress: ((buf: Buffer, name: string) => Promise<{ buffer: Buffer; contentType: string; changed: boolean }>) | null = null;

async function loadCompressor() {
  try {
    // The app's own encoder (720p H.264, AAC, faststart) — same as new uploads.
    const mod: any = await import(new URL('../src/services/video.service.ts', import.meta.url).href);
    compress = mod.compressVideoBuffer;
  } catch (err: any) {
    log(`  video re-encoding unavailable (${err?.message ?? err}); videos are copied as they are`);
  }
}

async function copy(m: Move, targets: Record<string, Map<string, Obj>>): Promise<void> {
  const existing = targets[m.to.bucket]?.get(m.to.key);
  if (existing && (existing.size === m.size || m.recompress)) {
    m.done = true;
    m.newSize = existing.size;
    return; // made on an earlier run
  }

  const head = await clientFor(m.from.bucket).send(new HeadObjectCommand({ Bucket: m.from.bucket, Key: m.from.key }));
  const meta = {
    ContentType: head.ContentType,
    ContentDisposition: head.ContentDisposition,
    CacheControl: m.to.bucket === TARGET_PRIVATE ? 'private, max-age=3600' : 'public, max-age=31536000, immutable',
  };

  if (m.recompress && compress) {
    const obj = await clientFor(m.from.bucket).send(new GetObjectCommand({ Bucket: m.from.bucket, Key: m.from.key }));
    const original = Buffer.from(await (obj.Body as any).transformToByteArray());
    const out = await compress(original, basename(m.from.key));
    const keep = out.changed && out.buffer.length <= original.length * (1 - VIDEO_MIN_SAVING);
    const body = keep ? out.buffer : original;
    await mainClient.send(new PutObjectCommand({
      Bucket: m.to.bucket, Key: m.to.key, Body: body, ...meta, ...(keep ? { ContentType: out.contentType } : {}),
    }));
    m.newSize = body.length;
    log(`    video ${basename(m.from.key)}: ${(original.length / 1e6).toFixed(1)} → ${(body.length / 1e6).toFixed(1)} MB${keep ? '' : ' (kept original)'}`);
  } else if (clientFor(m.from.bucket) === mainClient) {
    // Server-side copy, nothing downloaded.
    await mainClient.send(new CopyObjectCommand({
      Bucket: m.to.bucket, Key: m.to.key, CopySource: encodeURI(`${m.from.bucket}/${m.from.key}`),
      MetadataDirective: 'REPLACE', ...meta,
    }));
    m.newSize = m.size;
  } else {
    // The old Georgia bucket is on another token: stream through this process.
    const obj = await legacyClient.send(new GetObjectCommand({ Bucket: m.from.bucket, Key: m.from.key }));
    const body = Buffer.from(await (obj.Body as any).transformToByteArray());
    await mainClient.send(new PutObjectCommand({ Bucket: m.to.bucket, Key: m.to.key, Body: body, ...meta }));
    m.newSize = body.length;
  }

  const check = await mainClient.send(new HeadObjectCommand({ Bucket: m.to.bucket, Key: m.to.key }));
  if ((check.ContentLength ?? -1) !== m.newSize) throw new Error(`size mismatch after copy (${check.ContentLength} ≠ ${m.newSize})`);
  m.done = true;
}

// ── 4. Rewrite the databases ─────────────────────────────────────────────────

/** One row --apply changed: enough to put it back. */
interface Changed { db: string; table: string; column: string; rowId: string; pairs: Array<[string, string]> }

async function rewrite(lb: PrismaClient, ge: PrismaClient | null, refs: Ref[], newUrl: (r: Ref) => string | null, ready: Set<string>): Promise<Changed[]> {
  const changed: Changed[] = [];
  const byRow = new Map<string, Ref[]>();
  for (const r of refs) {
    const k = `${(r.field as any).db ?? 'propgroupleb'}|${r.field.table}|${r.field.column}|${r.rowId}`;
    byRow.set(k, [...(byRow.get(k) ?? []), r]);
  }
  let rows = 0;
  let skipped = 0;
  for (const [k, group] of byRow) {
    const [dbName, table, column, rowId] = k.split('|');
    const db = dbName === 'propgroup' ? ge : lb;
    if (!db) continue;
    const swap = new Map<string, string>();
    for (const r of group) {
      const n = newUrl(r);
      if (n && ready.has(n)) swap.set(r.url, n);
    }
    if (!swap.size) continue;

    const t = `"${table}"`;
    const c = `"${column}"`;
    try {
    const cur: any[] = await db.$queryRawUnsafe(`SELECT ${c} AS v FROM ${t} WHERE id = $1`, rowId);
    if (!cur.length) continue;
    const before = cur[0].v;
    const after = Array.isArray(before) ? before.map((u: string) => swap.get(u) ?? u) : swap.get(before) ?? before;
    if (JSON.stringify(after) === JSON.stringify(before)) continue;
    // Only if the row still holds what was read. Plain SQL: updatedAt stays.
    const n = Array.isArray(before)
      ? await db.$executeRawUnsafe(`UPDATE ${t} SET ${c} = $1::text[] WHERE id = $2 AND ${c} = $3::text[]`, after, rowId, before)
      : await db.$executeRawUnsafe(`UPDATE ${t} SET ${c} = $1 WHERE id = $2 AND ${c} = $3`, after, rowId, before);
    if (n) {
      rows++;
      // new → old, per value, so --rollback can undo exactly this.
      const pairs: Array<[string, string]> = [];
      const b = Array.isArray(before) ? before : [before];
      const a = Array.isArray(after) ? after : [after];
      a.forEach((u: string, i: number) => { if (u !== b[i]) pairs.push([u, b[i]]); });
      changed.push({ db: dbName, table, column, rowId, pairs });
    } else skipped++;
    } catch (err: any) {
      // One bad row must not stop the rest, or lose the rollback record.
      skipped++;
      log(`    row ${table}.${column} ${rowId} not rewritten: ${err?.message ?? err}`);
    }
  }
  log(`  rows rewritten: ${rows}${skipped ? `, ${skipped} skipped (edited meanwhile — run again)` : ''}`);
  return changed;
}

/**
 * Undo --apply: in every row it changed, put each new URL back to the value it
 * replaced. A URL added since (a photo uploaded after the switch) is left
 * alone — its file is in the new bucket and keeps working.
 */
async function rollback(lb: PrismaClient, ge: PrismaClient | null) {
  const row = await lb.systemSetting.findUnique({ where: { key: ROLLBACK_KEY } });
  const records = ((row?.value as unknown) as Changed[] | undefined) ?? [];
  if (!records.length) { log('Nothing to roll back: --apply has not changed any row.'); return; }
  let restored = 0;
  let unchanged = 0;
  for (const r of records) {
    const db = r.db === 'propgroup' ? ge : lb;
    if (!db) { log(`  skipped ${r.table} ${r.rowId}: GEORGIA_DATABASE_URL not given`); continue; }
    const back = new Map(r.pairs);
    const t = `"${r.table}"`;
    const c = `"${r.column}"`;
    const cur: any[] = await db.$queryRawUnsafe(`SELECT ${c} AS v FROM ${t} WHERE id = $1`, r.rowId);
    if (!cur.length) continue;
    const before = cur[0].v;
    const after = Array.isArray(before) ? before.map((u: string) => back.get(u) ?? u) : back.get(before) ?? before;
    if (JSON.stringify(after) === JSON.stringify(before)) { unchanged++; continue; }
    const n = Array.isArray(before)
      ? await db.$executeRawUnsafe(`UPDATE ${t} SET ${c} = $1::text[] WHERE id = $2 AND ${c} = $3::text[]`, after, r.rowId, before)
      : await db.$executeRawUnsafe(`UPDATE ${t} SET ${c} = $1 WHERE id = $2 AND ${c} = $3`, after, r.rowId, before);
    if (n) restored++;
  }
  await lb.systemSetting.update({ where: { key: ROLLBACK_KEY }, data: { value: [] } });
  log(`Rolled back ${restored} rows${unchanged ? ` (${unchanged} already on their old values)` : ''}. Now set the apps back to the old buckets and redeploy.`);
}

// ── 5. The bucket explains itself ────────────────────────────────────────────

async function writeIndex(buildings: Array<Owner & { country: string }>) {
  const rows = buildings
    .map((b) => [b.ref ?? '', b.title, b.country, propertyFolder(b), `${CDN}/${propertyFolder(b)}/`])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0]), undefined, { numeric: true }));
  const cell = (v: unknown) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const catalogue = [['reference', 'title', 'country', 'folder', 'public_folder_url'], ...rows].map((r) => r.map(cell).join(',')).join('\n') + '\n';
  const readme = `PropGroup media — what is where (generated ${new Date().toISOString()})

Bucket propgroup-data, public at ${CDN}

properties/<PG-ref>_<slug>/     one folder per property, named by its reference code
  photos/                       property photos (the first in the admin is the cover)
  unit-photos/                  photos of individual units
  videos/
  documents/<type>/             brochures, floor plans, contracts…
properties/_staging/            uploads on a property not saved yet
properties/_unlinked/           property photos sent in chats, no longer on a property
site/propgrouplb/…              propgrouplb.com logos and site images
site/propgrp/…                  propgrp.com logos and site images
submissions/<yyyy-mm>/          photos and videos from owner submissions
_index/catalogue.csv            every property: reference, title, country, folder

Chat media is in the separate private bucket propgroup-data-private (no public
address): chats/<whatsapp|instagram>/p-<person>/<yyyy-mm>/…

The reference code (PG-1042) is the one shown in the admin and quoted by clients.
A folder keeps its name when a property is renamed.
`;
  await mainClient.send(new PutObjectCommand({ Bucket: TARGET, Key: '_index/catalogue.csv', Body: catalogue, ContentType: 'text/csv; charset=utf-8', CacheControl: 'no-cache' }));
  await mainClient.send(new PutObjectCommand({ Bucket: TARGET, Key: '_index/README.txt', Body: readme, ContentType: 'text/plain; charset=utf-8', CacheControl: 'no-cache' }));
  log(`  wrote _index/catalogue.csv (${rows.length} properties) and _index/README.txt`);
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  if ((APPLY || ROLLBACK) && !process.env.GEORGIA_DATABASE_URL) throw new Error('GEORGIA_DATABASE_URL is required for --apply and --rollback (propgrp.com site media lives there)');
  fs.mkdirSync(OUT, { recursive: true });
  const lb = new PrismaClient();
  const ge = process.env.GEORGIA_DATABASE_URL ? new PrismaClient({ datasources: { db: { url: process.env.GEORGIA_DATABASE_URL } } }) : null;

  try {
    if (ROLLBACK) { await rollback(lb, ge); return; }
    const mode = APPLY ? 'APPLY (copy + switch the databases)' : COPY_ONLY ? 'COPY ONLY (databases untouched)' : 'dry run';
    log(`Mode: ${mode}  ·  ${OLD_MAIN} + ${LEGACY}  →  ${TARGET} (${CDN}) + ${TARGET_PRIVATE}`);
    log('Listing buckets');
    const buckets: Record<string, Map<string, Obj>> = {};
    for (const b of [OLD_MAIN, LEGACY, TARGET, TARGET_PRIVATE]) buckets[b] = await list(b);

    log('Reading references');
    const { refs, buildings } = await collect(lb, ge);
    log(`  ${refs.length} file references${ge ? '' : ' (Georgia database not given — its site media is left out)'}`);

    const { moves, newUrl, broken, inPlace } = plan(refs, buckets);
    const mb = (n: number) => +(n / 1e6).toFixed(1);
    const count = (xs: string[]) => xs.reduce((a: Record<string, number>, x) => ((a[x] = (a[x] ?? 0) + 1), a), {});
    const summary = {
      mode: APPLY ? 'apply' : COPY_ONLY ? 'copy' : 'dry-run',
      references: refs.length,
      filesToCopy: moves.length,
      sizeMB: mb(moves.reduce((s, m) => s + m.size, 0)),
      alreadyInNewBuckets: inPlace.size,
      fromBucket: count(moves.map((m) => m.from.bucket)),
      toFolder: count(moves.map((m) =>
        m.to.bucket === TARGET_PRIVATE ? `${TARGET_PRIVATE}: chats/${m.to.key.split('/')[1]}`
          : m.to.key.startsWith('properties/') && !m.to.key.startsWith('properties/_') ? `properties/<PG-ref>_<slug>/${m.to.key.split('/')[2]}`
            : m.to.key.split('/').slice(0, 2).join('/'))),
      videosToReencode: moves.filter((m) => m.recompress).length,
      videosToReencodeMB: mb(moves.filter((m) => m.recompress).reduce((s, m) => s + m.size, 0)),
      brokenReferences: broken.length,
    };
    csv('plan.csv', ['from_bucket', 'from_key', 'to_bucket', 'to_key', 'size', 'reencode_video', 'decided_by'],
      moves.map((m) => [m.from.bucket, m.from.key, m.to.bucket, m.to.key, m.size, m.recompress ? 'yes' : '', m.reason]));
    csv('broken.csv', ['table', 'column', 'row_id', 'url'], broken.map((r) => [r.field.table, r.field.column, r.rowId, r.url]));
    log(JSON.stringify(summary, null, 2));

    if (!APPLY && !COPY_ONLY) {
      log(`\nDry run — nothing changed. Every file: ${OUT}/plan.csv. Already-broken links: ${OUT}/broken.csv.`);
      return;
    }

    if (moves.some((m) => m.recompress)) await loadCompressor();
    const plain = moves.filter((m) => !m.recompress);
    const videos = moves.filter((m) => m.recompress);
    let n = 0;
    const run = async (m: Move) => {
      try {
        await copy(m, buckets);
      } catch (err: any) {
        m.error = err?.message ?? String(err);
        log(`    FAILED ${m.from.bucket}/${m.from.key}: ${m.error}`);
      }
      if (++n % 100 === 0) log(`    ${n}/${moves.length}`);
    };
    log(`Copying ${plain.length} files`);
    await mapLimit(plain, 8, run);
    if (videos.length) {
      log(`Re-encoding and copying ${videos.length} large videos (a few minutes each is normal)`);
      await mapLimit(videos, 2, run);
    }
    const failed = moves.filter((m) => !m.done);
    log(`  copied ${moves.length - failed.length}, failed ${failed.length}`);

    const resultCsv = () => csv('result.csv', ['from_bucket', 'from_key', 'to_bucket', 'to_key', 'size_before', 'size_after', 'status'],
      moves.map((m) => [m.from.bucket, m.from.key, m.to.bucket, m.to.key, m.size, m.newSize ?? '', m.done ? 'copied' : `FAILED: ${m.error}`]));
    if (COPY_ONLY) {
      resultCsv();
      const sizeAfter = moves.reduce((s, m) => s + (m.newSize ?? m.size), 0);
      log(`\nCopy done (${mb(sizeAfter)} MB in the new buckets). The databases were NOT changed: both websites still read the old buckets.`);
      if (failed.length) log(`${failed.length} failed — run --copy again.`);
      return;
    }

    // Only URLs whose file is really at its destination are written.
    const ready = new Set<string>(inPlace);
    for (const m of moves) if (m.done) ready.add(urlFor(m.to));

    log('Rewriting databases');
    const changed = await rewrite(lb, ge, refs, newUrl, ready);
    // Kept in the database (and in rollback.json) so --rollback can undo it,
    // merged with earlier --apply runs.
    const prevRb = await lb.systemSetting.findUnique({ where: { key: ROLLBACK_KEY } });
    const allChanged = [...(((prevRb?.value as unknown) as Changed[] | undefined) ?? []), ...changed];
    await lb.systemSetting.upsert({
      where: { key: ROLLBACK_KEY },
      create: { key: ROLLBACK_KEY, value: allChanged as any, category: 'storage', description: 'Rows changed by the storage migration, for --rollback.' },
      update: { value: allChanged as any },
    });
    fs.writeFileSync(path.join(OUT, 'rollback.json'), JSON.stringify(allChanged, null, 1));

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

    const before = moves.reduce((s, m) => s + m.size, 0);
    const after = moves.reduce((s, m) => s + (m.newSize ?? m.size), 0);
    resultCsv();
    log(`\nDone: ${mb(before)} MB → ${mb(after)} MB. The websites now read the new bucket. Every file: ${OUT}/result.csv. Undo: --rollback.`);
    if (failed.length) log(`${failed.length} failed — their rows were left on the old URL. Run --apply again.`);
  } finally {
    await lb.$disconnect();
    await ge?.$disconnect();
  }
}

main().catch((err) => {
  log(`storage-migrate failed: ${err?.message ?? err}`);
  process.exit(1);
});

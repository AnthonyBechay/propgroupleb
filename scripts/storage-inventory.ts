/**
 * Storage inventory — Phase 1 of the R2 migration (STORAGE-MIGRATION.md at
 * the workspace root).
 *
 * Answers two questions, for both buckets and both databases:
 *   1. What is stored where?       (every object in every bucket)
 *   2. What points at it?          (every file URL in every database row)
 * and joins them, so each object and each reference gets a status:
 *
 *   ok            referenced, and found in the bucket its URL points to
 *   wrong-bucket  referenced on one bucket's domain, but stored in the other
 *   broken        referenced, found in no bucket
 *   orphan        stored, referenced by nothing
 *   unverified    the bucket it points to could not be listed or checked
 *
 * READ-ONLY. Databases are opened with `default_transaction_read_only = on`
 * and only SELECTed from; buckets are only listed (and, when a bucket cannot
 * be listed, single objects are HEAD-checked over the public CDN). Nothing is
 * written anywhere except the output folder.
 *
 * It does not know the schema on purpose: it scans every text, text[] and
 * JSON column in every table, so a URL in a column nobody remembered (chat
 * text, CMS JSON, a reserved model, the Georgia database's 25 orphaned
 * tables) is still found.
 *
 * Usage — inside the backend container, which already has the R2 keys and
 * DATABASE_URL:
 *
 *   docker exec <backend> sh -c 'cd /app/apps/backend && \
 *     GEORGIA_DATABASE_URL=… npx tsx scripts/storage-inventory.ts'
 *   docker cp <backend>:/tmp/storage-inventory ./storage-inventory
 *
 * Environment:
 *   DATABASE_URL                 back-office database (required)
 *   GEORGIA_DATABASE_URL         propgrp.com's database (optional, recommended)
 *   R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY
 *   R2_BUCKET_NAME               public bucket (default propgroup-data)
 *   R2_PRIVATE_BUCKET_NAME       private chat-media bucket (default propgroup-data-private)
 *   LEGACY_R2_ACCESS_KEY_ID / LEGACY_R2_SECRET_ACCESS_KEY
 *                                only if this app's R2 token cannot read the
 *                                second bucket
 *   INVENTORY_OUT                output folder (default /tmp/storage-inventory)
 *
 * Flags:
 *   --no-head    when a bucket can't be listed, don't fall back to checking
 *                each referenced object over its public CDN
 */

import { PrismaClient } from '@prisma/client';
import { S3Client, ListObjectsV2Command } from '@aws-sdk/client-s3';
import fs from 'fs';
import path from 'path';

/* eslint-disable @typescript-eslint/no-explicit-any */

// ── Configuration ────────────────────────────────────────────────────────────

// Written for the December 2026 migration, when the two buckets were the old
// `propgroupleb` and `propgroup`. Since then: the public bucket and the private
// chat-media bucket. ("LEGACY" below just means the second bucket.)
const CANONICAL = process.env.R2_BUCKET_NAME || 'propgroup-data';
const LEGACY = process.env.R2_PRIVATE_BUCKET_NAME || process.env.LEGACY_BUCKET_NAME || 'propgroup-data-private';
const OUT = process.env.INVENTORY_OUT || '/tmp/storage-inventory';
const NO_HEAD = process.argv.includes('--no-head');

/** Public CDN per bucket — used for HEAD checks when a bucket can't be listed. */
const CDN: Record<string, string> = {
  [CANONICAL]: 'https://media.propgrouplb.com',
  // the private bucket has no public domain: it can only be listed
};

/**
 * Which bucket a URL's host means. `either` = the propgrp.com proxy, which
 * reads canonical first and falls back to legacy.
 */
const HOST_BUCKET: Record<string, string> = {
  'media.propgrouplb.com': CANONICAL,
  'api.propgrouplb.com': 'either', // public files, or chat media in the private bucket
  'api.propgrp.com': 'either',
};

/** Top-level folders our upload code has ever written. Used to spot bare keys. */
const KNOWN_ROOTS = [
  'buildings', 'properties', 'units', 'videos', 'documents', 'submissions',
  'chats', 'site', 'branding', 'general', 'users',
];

const DATABASES: Array<{ name: string; url: string | undefined; relativeProxyBucket: string }> = [
  // A relative /api/files/<key> in the back office is served by its own proxy.
  { name: 'propgroupleb', url: process.env.DATABASE_URL, relativeProxyBucket: CANONICAL },
  // In propgrp.com's DB it is served by that app's proxy: canonical, then legacy.
  { name: 'propgroup', url: process.env.GEORGIA_DATABASE_URL, relativeProxyBucket: 'either' },
];

// ── Types ────────────────────────────────────────────────────────────────────

interface StoredObject {
  bucket: string;
  key: string;
  size: number;
  lastModified: string;
}

interface Reference {
  database: string;
  table: string;
  column: string;
  rowId: string;
  value: string;
  key: string;
  /** canonical / legacy bucket name, 'either', or 'unknown' (e.g. a pub-*.r2.dev URL) */
  pointsTo: string;
  foundIn: string[];
  status: string;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function log(msg: string) {
  process.stderr.write(`${msg}\n`);
}

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function writeCsv(file: string, header: string[], rows: unknown[][]) {
  const body = [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\n');
  fs.writeFileSync(path.join(OUT, file), body + '\n');
}

/** Same blanking as utils/storage-usage.ts → keyShape, so the two reports line up. */
function keyShape(key: string): string {
  const parts = key.split('/');
  if (parts.length === 1) return '<root>/<file>';
  if (parts[0] === 'chats') return `chats/${parts[1] ?? '?'}/…`;
  const dirs = parts.slice(0, -1);
  return (
    dirs
      .map((d, i) => (i === 1 && dirs.length > 1 && !/^(images|videos|documents)$/.test(d) ? '*' : d))
      .join('/') + '/<file>'
  );
}

function cleanKey(raw: string): string {
  let k = raw.replace(/[)\].,;]+$/, ''); // trailing punctuation from prose/markdown
  k = k.split(/[?#]/)[0];
  try {
    k = decodeURIComponent(k);
  } catch {
    /* keep as is */
  }
  return k.replace(/^\/+/, '');
}

const URL_RE = /https?:\/\/[^\s"'<>(){}\\|,]+/g;
const REL_PROXY_RE = /(?:^|[\s"'(,{=])(\/api\/files\/[^\s"'<>(){}\\|,]+)/g;
const BARE_KEY_RE = new RegExp(
  `(?:^|[\\s"'{,])((?:${KNOWN_ROOTS.join('|')})/[^\\s"'<>(){}\\\\|,]+\\.[A-Za-z0-9]{2,5})(?=$|[\\s"'},])`,
  'g'
);

/**
 * Every storage reference inside one cell value. A cell can hold several (a
 * text[] of images, a chat message with links, CMS JSON).
 */
function extract(value: string, relativeProxyBucket: string): Array<{ key: string; pointsTo: string; raw: string }> {
  const found: Array<{ key: string; pointsTo: string; raw: string }> = [];

  for (const m of value.matchAll(URL_RE)) {
    const raw = m[0];
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      continue;
    }
    const host = u.host.toLowerCase();
    const p = u.pathname;
    if (/^pub-[a-f0-9]+\.r2\.dev$/.test(host)) {
      found.push({ key: cleanKey(p), pointsTo: 'unknown', raw });
    } else if (host.endsWith('.r2.cloudflarestorage.com')) {
      // https://<account>.r2.cloudflarestorage.com/<bucket>/<key>
      const [, bucket, ...rest] = p.split('/');
      found.push({ key: cleanKey(rest.join('/')), pointsTo: bucket || 'unknown', raw });
    } else if (host in HOST_BUCKET) {
      const isProxy = p.startsWith('/api/files/');
      if (host.startsWith('api.') && !isProxy) continue; // an API link, not a file
      const key = cleanKey(isProxy ? p.slice('/api/files/'.length) : p.replace(/^\/cdn-cgi\/image\/[^/]+/, ''));
      if (key) found.push({ key, pointsTo: HOST_BUCKET[host], raw });
    }
  }

  for (const m of value.matchAll(REL_PROXY_RE)) {
    const key = cleanKey(m[1].slice('/api/files/'.length));
    if (key) found.push({ key, pointsTo: relativeProxyBucket, raw: m[1] });
  }

  // Bare keys ("buildings/x/images/1.jpg"), but not the path part of a URL
  // already matched above.
  const withoutUrls = value.replace(URL_RE, ' ').replace(REL_PROXY_RE, ' ');
  for (const m of withoutUrls.matchAll(BARE_KEY_RE)) {
    found.push({ key: cleanKey(m[1]), pointsTo: relativeProxyBucket, raw: m[1] });
  }

  return found;
}

// ── Buckets ──────────────────────────────────────────────────────────────────

function s3(accessKeyId?: string, secretAccessKey?: string): S3Client {
  return new S3Client({
    region: 'auto',
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: accessKeyId || process.env.R2_ACCESS_KEY_ID || '',
      secretAccessKey: secretAccessKey || process.env.R2_SECRET_ACCESS_KEY || '',
    },
  });
}

async function listBucket(client: S3Client, bucket: string): Promise<StoredObject[] | null> {
  const out: StoredObject[] = [];
  let token: string | undefined;
  try {
    do {
      const page = await client.send(
        new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token, MaxKeys: 1000 })
      );
      for (const o of page.Contents ?? []) {
        out.push({
          bucket,
          key: o.Key!,
          size: o.Size ?? 0,
          lastModified: o.LastModified?.toISOString() ?? '',
        });
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
      log(`  ${bucket}: ${out.length} objects…`);
    } while (token);
    return out;
  } catch (err: any) {
    log(`  ${bucket}: could not list (${err?.name ?? 'error'}: ${err?.message ?? err})`);
    return null;
  }
}

/** HEAD over the public CDN. true / false, or null if the answer was neither 200 nor 404. */
async function existsOnCdn(bucket: string, key: string): Promise<boolean | null> {
  const base = CDN[bucket];
  if (!base) return null;
  const url = `${base}/${key.split('/').map(encodeURIComponent).join('/')}`;
  try {
    const res = await fetch(url, { method: 'HEAD' });
    if (res.status === 200) return true;
    if (res.status === 404) return false;
    return null;
  } catch {
    return null;
  }
}

async function mapLimit<T>(items: T[], limit: number, fn: (t: T) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) await fn(items[i++]);
    })
  );
}

// ── Databases ────────────────────────────────────────────────────────────────

function withSingleConnection(url: string): string {
  // One connection, so the read-only SET below covers every query.
  return url + (url.includes('?') ? '&' : '?') + 'connection_limit=1';
}

async function scanDatabase(db: (typeof DATABASES)[number]): Promise<Reference[]> {
  const prisma = new PrismaClient({ datasources: { db: { url: withSingleConnection(db.url!) } } });
  const refs: Reference[] = [];
  try {
    await prisma.$executeRawUnsafe('SET SESSION default_transaction_read_only = on');

    const columns: Array<{ table_name: string; column_name: string; data_type: string }> =
      await prisma.$queryRawUnsafe(`
        SELECT c.table_name, c.column_name, c.data_type
        FROM information_schema.columns c
        JOIN information_schema.tables t
          ON t.table_schema = c.table_schema AND t.table_name = c.table_name
        WHERE c.table_schema = 'public'
          AND t.table_type = 'BASE TABLE'
          AND (c.data_type IN ('text', 'character varying', 'json', 'jsonb')
               OR (c.data_type = 'ARRAY' AND c.udt_name IN ('_text', '_varchar')))
        ORDER BY c.table_name, c.column_name`);

    // Primary key per table, for a row id people can look up. Falls back to ctid.
    const pks: Array<{ table_name: string; column_name: string }> = await prisma.$queryRawUnsafe(`
      SELECT tc.table_name, kcu.column_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
      WHERE tc.table_schema = 'public' AND tc.constraint_type = 'PRIMARY KEY'`);
    const pkOf = new Map<string, string>();
    for (const r of pks) if (!pkOf.has(r.table_name)) pkOf.set(r.table_name, r.column_name);

    // Cheap pre-filter in SQL; the precise parsing happens in extract().
    const filter = `(assets\\.propgr|/api/files/|r2\\.dev|r2\\.cloudflarestorage|(^|[{,"[:space:]])(${KNOWN_ROOTS.join('|')})/)`;

    log(`  ${db.name}: scanning ${columns.length} text/JSON columns`);
    for (const col of columns) {
      const t = `"${col.table_name.replace(/"/g, '""')}"`;
      const c = `"${col.column_name.replace(/"/g, '""')}"`;
      const pk = pkOf.get(col.table_name);
      const id = pk ? `"${pk.replace(/"/g, '""')}"::text` : 'ctid::text';
      let rows: Array<{ rid: string; v: string }>;
      try {
        rows = await prisma.$queryRawUnsafe(
          `SELECT ${id} AS rid, ${c}::text AS v FROM ${t} WHERE ${c}::text ~ $1`,
          filter
        );
      } catch (err: any) {
        log(`    skipped ${col.table_name}.${col.column_name}: ${err?.message ?? err}`);
        continue;
      }
      for (const row of rows) {
        for (const hit of extract(row.v, db.relativeProxyBucket)) {
          refs.push({
            database: db.name,
            table: col.table_name,
            column: col.column_name,
            rowId: row.rid,
            value: hit.raw,
            key: hit.key,
            pointsTo: hit.pointsTo,
            foundIn: [],
            status: '',
          });
        }
      }
      if (rows.length) log(`    ${col.table_name}.${col.column_name}: ${rows.length} rows`);
    }
  } finally {
    await prisma.$disconnect();
  }
  return refs;
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  fs.mkdirSync(OUT, { recursive: true });

  log('Listing buckets');
  const canonicalClient = s3();
  const legacyClient = process.env.LEGACY_R2_ACCESS_KEY_ID
    ? s3(process.env.LEGACY_R2_ACCESS_KEY_ID, process.env.LEGACY_R2_SECRET_ACCESS_KEY)
    : canonicalClient;
  const listed: Record<string, StoredObject[] | null> = {
    [CANONICAL]: await listBucket(canonicalClient, CANONICAL),
    [LEGACY]: await listBucket(legacyClient, LEGACY),
  };
  const index: Record<string, Map<string, StoredObject>> = {};
  for (const [bucket, objs] of Object.entries(listed)) {
    if (objs) index[bucket] = new Map(objs.map((o) => [o.key, o]));
  }

  log('Scanning databases');
  const refs: Reference[] = [];
  const scanned: string[] = [];
  for (const db of DATABASES) {
    if (!db.url) {
      log(`  ${db.name}: skipped (no connection string)`);
      continue;
    }
    try {
      refs.push(...(await scanDatabase(db)));
      scanned.push(db.name);
    } catch (err: any) {
      // The Georgia database belongs to another Coolify app and may not be
      // reachable from this container's network. Report it and carry on:
      // the buckets and the back-office database are most of the answer.
      if (db.name === 'propgroupleb') throw err;
      log(`  ${db.name}: could not scan (${err?.message?.split('\n').slice(-1)[0] ?? err}) — skipped`);
    }
  }

  log(`Resolving ${refs.length} references`);
  // For buckets we couldn't list, HEAD each distinct referenced key over the CDN.
  const headCache = new Map<string, boolean | null>();
  const unlisted = [CANONICAL, LEGACY].filter((b) => !index[b]);
  if (unlisted.length && !NO_HEAD) {
    const keys = [...new Set(refs.map((r) => r.key))];
    const jobs = unlisted.flatMap((b) => keys.map((k) => ({ b, k })));
    log(`  HEAD-checking ${jobs.length} key/bucket pairs over the CDN for ${unlisted.join(', ')}`);
    await mapLimit(jobs, 16, async ({ b, k }) => {
      headCache.set(`${b}\u0000${k}`, await existsOnCdn(b, k));
    });
  }

  function presence(bucket: string, key: string): boolean | null {
    if (index[bucket]) return index[bucket].has(key);
    return headCache.get(`${bucket}\u0000${key}`) ?? null;
  }

  for (const r of refs) {
    const inCanonical = presence(CANONICAL, r.key);
    const inLegacy = presence(LEGACY, r.key);
    r.foundIn = [inCanonical && CANONICAL, inLegacy && LEGACY].filter(Boolean) as string[];
    const expected = r.pointsTo === 'either' ? [CANONICAL, LEGACY] : r.pointsTo === 'unknown' ? [] : [r.pointsTo];

    if (expected.some((b) => r.foundIn.includes(b))) r.status = 'ok';
    else if (r.foundIn.length) r.status = 'wrong-bucket';
    else if (inCanonical === null || inLegacy === null) r.status = 'unverified';
    else r.status = 'broken';
  }

  // Objects: how often each is referenced, and orphans.
  const refCount = new Map<string, number>();
  for (const r of refs) for (const b of r.foundIn) {
    const k = `${b}\u0000${r.key}`;
    refCount.set(k, (refCount.get(k) ?? 0) + 1);
  }
  const objects = Object.values(listed).flatMap((o) => o ?? []);

  // ── Write ──
  writeCsv(
    'objects.csv',
    ['bucket', 'key', 'shape', 'size_bytes', 'last_modified', 'reference_count', 'status'],
    objects.map((o) => {
      const n = refCount.get(`${o.bucket}\u0000${o.key}`) ?? 0;
      return [o.bucket, o.key, keyShape(o.key), o.size, o.lastModified, n, n ? 'referenced' : 'orphan'];
    })
  );
  writeCsv(
    'references.csv',
    ['database', 'table', 'column', 'row_id', 'key', 'shape', 'points_to', 'found_in', 'status', 'value'],
    refs.map((r) => [
      r.database, r.table, r.column, r.rowId, r.key, keyShape(r.key),
      r.pointsTo, r.foundIn.join('+'), r.status, r.value,
    ])
  );

  // ── Summary ──
  const count = <T,>(xs: T[], f: (x: T) => string) => {
    const m: Record<string, number> = {};
    for (const x of xs) m[f(x)] = (m[f(x)] ?? 0) + 1;
    return Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1]));
  };
  const sizeOf = (xs: StoredObject[]) => xs.reduce((s, o) => s + o.size, 0);
  const summary = {
    generatedAt: new Date().toISOString(),
    databasesScanned: scanned,
    buckets: Object.fromEntries(
      [CANONICAL, LEGACY].map((b) => {
        const objs = listed[b];
        if (!objs) return [b, { listed: false }];
        const orphans = objs.filter((o) => !refCount.get(`${b}\u0000${o.key}`));
        return [
          b,
          {
            listed: true,
            objects: objs.length,
            sizeMB: +(sizeOf(objs) / 1e6).toFixed(1),
            referenced: objs.length - orphans.length,
            orphans: orphans.length,
            orphanSizeMB: +(sizeOf(orphans) / 1e6).toFixed(1),
            byShape: count(objs, (o) => keyShape(o.key)),
          },
        ];
      })
    ),
    references: {
      total: refs.length,
      distinctKeys: new Set(refs.map((r) => r.key)).size,
      byStatus: count(refs, (r) => r.status),
      byPointsTo: count(refs, (r) => r.pointsTo),
      byColumn: count(refs, (r) => `${r.database}.${r.table}.${r.column}`),
      legacyByColumn: count(
        refs.filter((r) => r.foundIn.includes(LEGACY) && !r.foundIn.includes(CANONICAL)),
        (r) => `${r.database}.${r.table}.${r.column}`
      ),
    },
  };
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');

  log(`\nWrote ${OUT}/objects.csv, references.csv, summary.json`);
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
}

main().catch((err) => {
  log(`storage-inventory failed: ${err?.stack ?? err}`);
  process.exit(1);
});

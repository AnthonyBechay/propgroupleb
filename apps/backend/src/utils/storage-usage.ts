/**
 * Storage usage monitor — Phase 1 of the R2 migration (see
 * ../STORAGE-MIGRATION.md at the workspace root).
 *
 * Counts what the `/api/files/*` proxy serves, from which bucket, and who
 * asked for it, so the legacy bucket can be retired on evidence rather than
 * on a guess. The proxy is excluded from the request log on purpose (it is
 * the noisiest route), so this aggregates in memory and writes ONE summary
 * line per interval instead of one line per request.
 *
 *   docker logs <backend> 2>&1 | grep '\[storage-usage\]'
 *
 * Privacy: keys under private prefixes (chats/, documents/, submissions/) are
 * never recorded individually — a chat key contains the client's phone
 * number. Only their prefix is counted. Referers are reduced to a hostname;
 * no IPs are kept.
 *
 * Counters live in this process only and restart with it. The hourly log
 * lines are the durable record.
 */
import { logger } from './logger.js';

const FLUSH_EVERY_MS = 60 * 60 * 1000;
/** Per-key detail is capped so a crawler walking random keys cannot grow memory. */
const MAX_TRACKED_KEYS = 2000;
const PRIVATE_PREFIXES = ['chats/', 'documents/', 'submissions/'];

export type ServedFrom = string | 'not-found' | 'error';

interface Counts {
  /** "<bucket> <prefix-shape>" → hits */
  byShape: Map<string, number>;
  /** "<bucket> <referer host>" → hits */
  byReferer: Map<string, number>;
  /** "<bucket> <key>" → hits (public prefixes only) */
  byKey: Map<string, number>;
  total: number;
  droppedKeys: number;
}

function empty(): Counts {
  return { byShape: new Map(), byReferer: new Map(), byKey: new Map(), total: 0, droppedKeys: 0 };
}

let sinceBoot = empty();
let sinceFlush = empty();
const bootedAt = new Date().toISOString();
let lastFlushAt = bootedAt;

function isPrivate(key: string): boolean {
  return PRIVATE_PREFIXES.some((p) => key.startsWith(p)) || key.includes('/documents/');
}

/**
 * The folder structure of a key with the variable parts blanked out:
 * `buildings/my-flat/images/123-a.jpg` → `buildings/*\/images/<file>`.
 */
export function keyShape(key: string): string {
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

function refererHost(referer: string | undefined): string {
  if (!referer) return '(none)';
  try {
    return new URL(referer).host || '(none)';
  } catch {
    return '(invalid)';
  }
}

function bump(map: Map<string, number>, k: string) {
  map.set(k, (map.get(k) ?? 0) + 1);
}

function recordInto(c: Counts, key: string, servedFrom: ServedFrom, ref: string) {
  c.total++;
  bump(c.byShape, `${servedFrom} ${keyShape(key)}`);
  bump(c.byReferer, `${servedFrom} ${ref}`);
  if (isPrivate(key)) return;
  const k = `${servedFrom} ${key}`;
  if (c.byKey.has(k) || c.byKey.size < MAX_TRACKED_KEYS) bump(c.byKey, k);
  else c.droppedKeys++;
}

/** Record one proxy read. Never throws — monitoring must not break serving. */
export function recordFileRead(key: string, servedFrom: ServedFrom, referer?: string): void {
  try {
    const ref = refererHost(referer);
    recordInto(sinceBoot, key, servedFrom, ref);
    recordInto(sinceFlush, key, servedFrom, ref);
  } catch {
    /* ignore */
  }
}

function top(map: Map<string, number>, n: number): Record<string, number> {
  return Object.fromEntries([...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n));
}

function summarise(c: Counts, keyLimit: number) {
  const byBucket: Record<string, number> = {};
  for (const [k, v] of c.byShape) {
    const bucket = k.split(' ')[0];
    byBucket[bucket] = (byBucket[bucket] ?? 0) + v;
  }
  return {
    total: c.total,
    byBucket,
    byShape: top(c.byShape, 50),
    byReferer: top(c.byReferer, 50),
    topKeys: top(c.byKey, keyLimit),
    keysTracked: c.byKey.size,
    keysDropped: c.droppedKeys,
  };
}

/** Everything since this process started — for the admin endpoint. */
export function storageUsageSnapshot() {
  return { since: bootedAt, lastFlushAt, ...summarise(sinceBoot, 500) };
}

function flush() {
  if (sinceFlush.total > 0) {
    logger.info('[storage-usage]', {
      from: lastFlushAt,
      to: new Date().toISOString(),
      ...summarise(sinceFlush, 100),
    });
  }
  sinceFlush = empty();
  lastFlushAt = new Date().toISOString();
}

setInterval(flush, FLUSH_EVERY_MS).unref();

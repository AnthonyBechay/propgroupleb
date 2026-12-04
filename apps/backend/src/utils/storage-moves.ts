/**
 * Where files moved by the December 2026 storage migration went (the one-off
 * script that did it, scripts/storage-migrate.ts, is in git history).
 *
 * The migration rewrites every database row, but old links live on outside
 * it: messages already sent on WhatsApp, search engines, other people's
 * bookmarks. It saves old key → new URL in SystemSetting `storage_moves_v1`,
 * and the file proxy answers a request for a moved key with a redirect, so
 * those links keep working after the old copies are cleaned up.
 */
import { prisma } from '@propgroup/db';
import { logger } from './logger.js';

const KEY = 'storage_moves_v1';
const TTL_MS = 10 * 60 * 1000;

let cache: { at: number; map: Record<string, string> } | null = null;
let loading: Promise<Record<string, string>> | null = null;

async function load(): Promise<Record<string, string>> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.map;
  if (!loading) {
    loading = prisma.systemSetting
      .findUnique({ where: { key: KEY } })
      .then((row) => {
        const map = row?.value && typeof row.value === 'object' ? (row.value as Record<string, string>) : {};
        cache = { at: Date.now(), map };
        return map;
      })
      .catch((err) => {
        logger.warn('Storage move map not loaded', { error: (err as Error).message });
        cache = { at: Date.now(), map: cache?.map ?? {} };
        return cache.map;
      })
      .finally(() => {
        loading = null;
      });
  }
  return loading;
}

/** The new URL for a key the migration moved, or null. */
export async function movedTo(key: string): Promise<string | null> {
  const map = await load();
  const url = map[key];
  return typeof url === 'string' && /^https:\/\//.test(url) ? url : null;
}

/**
 * Keeping a property's media in the property's own folder.
 *
 * Uploads go straight to `properties/<PG-ref>_<slug>/…` when the property is
 * known (see propertyFolder in services/upload.service.ts). Two kinds of file
 * can still end up attached to a property from somewhere else:
 *
 *   properties/_staging/…  uploaded on the "new property" form, before the
 *                          property (and so its reference code) existed
 *   chats/…, submissions/… an owner's photos, attached when their submission
 *                          is approved. Chat media is staff-only, so a public
 *                          listing must never point at it.
 *
 * adoptPropertyMedia() copies those into the property's folder and repoints
 * the property and its units at the copies. Originals are left alone: the
 * chat and the submission still show what was sent, and staged files are
 * swept by an R2 lifecycle rule on `properties/_staging/`. That also makes it
 * safe to run repeatedly — a form that re-saves an old staged URL is simply
 * adopted again, onto the same destination key.
 */
import { prisma } from '@propgroup/db';
import { logger } from './logger.js';
import {
  copyObject,
  extractKeyFromUrl,
  propertyFolder,
  urlForKey,
  STAGING_PREFIX,
  type MediaOwner,
} from '../services/upload.service.js';

const OWNER_SELECT = { id: true, ref: true, slug: true, title: true } as const;

/**
 * The property an upload belongs to, from what the admin form sends: a
 * building id, its slug, or one of its previous slugs. Null when nothing
 * matches — e.g. the title typed on a property that isn't saved yet — and the
 * upload is then staged.
 */
export async function resolveMediaOwner(hint: unknown): Promise<MediaOwner | null> {
  if (typeof hint !== 'string' || !hint.trim()) return null;
  const h = hint.trim();
  try {
    return await prisma.building.findFirst({
      where: { OR: [{ id: h }, { slug: h }, { previousSlugs: { has: h } }] },
      select: OWNER_SELECT,
    });
  } catch {
    return null;
  }
}

function needsAdopting(key: string): boolean {
  return key.startsWith(STAGING_PREFIX) || key.startsWith('chats/') || key.startsWith('submissions/');
}

/**
 * Copy staged / chat / submission media attached to a property into its own
 * folder, and point the property and its units at the copies.
 *
 * Never throws: a file that fails to copy keeps its old URL, which still
 * works, and is tried again on the next save.
 */
export async function adoptPropertyMedia(buildingId: string): Promise<number> {
  try {
    const b = await prisma.building.findUnique({
      where: { id: buildingId },
      select: { ...OWNER_SELECT, images: true, videoUrl: true, units: { select: { id: true, images: true } } },
    });
    if (!b) return 0;

    const folder = propertyFolder(b);
    const done = new Map<string, string>();
    let moved = 0;

    const adopt = async (url: string, sub: string): Promise<string> => {
      const key = extractKeyFromUrl(url);
      if (!key || !needsAdopting(key)) return url;
      const cached = done.get(url);
      if (cached) return cached;
      const dest = `${folder}/${sub}/${key.split('/').pop()}`;
      try {
        if (!(await copyObject(key, dest))) return url;
      } catch (err) {
        logger.warn('Media not moved into its property folder', { buildingId, key, error: (err as Error).message });
        return url;
      }
      const next = urlForKey(dest);
      done.set(url, next);
      moved++;
      return next;
    };

    const images: string[] = [];
    for (const u of b.images) images.push(await adopt(u, 'photos'));
    const videoUrl = b.videoUrl ? await adopt(b.videoUrl, 'videos') : b.videoUrl;

    if (images.some((u, i) => u !== b.images[i]) || videoUrl !== b.videoUrl) {
      // Only if nobody saved the property meanwhile — otherwise this would
      // overwrite their edit with what was read above. The next save adopts.
      await prisma.building.updateMany({
        where: { id: b.id, images: { equals: b.images }, videoUrl: b.videoUrl },
        data: { images, videoUrl },
      });
    }

    for (const unit of b.units) {
      const next: string[] = [];
      for (const u of unit.images) next.push(await adopt(u, 'unit-photos'));
      if (next.some((u, i) => u !== unit.images[i])) {
        await prisma.unit.updateMany({
          where: { id: unit.id, images: { equals: unit.images } },
          data: { images: next },
        });
      }
    }

    if (moved) logger.info('Moved media into its property folder', { buildingId, folder, files: moved });
    return moved;
  } catch (err) {
    logger.error('adoptPropertyMedia failed', err, { buildingId });
    return 0;
  }
}

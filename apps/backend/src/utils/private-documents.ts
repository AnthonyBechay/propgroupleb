import path from 'node:path';
import { prisma } from '@propgroup/db';
import { logger } from './logger.js';
import {
  isDocumentKey,
  extractKeyFromUrl,
  urlForKey,
  movePublicToPrivate,
  copyObject,
  deleteFile,
  propertyFolder,
  sanitizeForPath,
} from '../services/upload.service.js';

const MARKER = 'documents_private_v1';

/**
 * One-time move of every property document off the public CDN.
 *
 * Documents used to be written to the public bucket, so a contract marked
 * private was still readable by anyone holding its media.propgrouplb.com URL.
 * New uploads now go to the private bucket (isDocumentKey in upload.service);
 * this moves the ones uploaded before that and points their rows at the
 * /api/files proxy, which checks `isPublic` on every read.
 *
 * Runs in the background after boot, and is marked done only when every
 * document moved: a failure is logged and retried on the next boot. Each
 * public copy is deleted only after its private copy is confirmed.
 */
export async function makeDocumentsPrivate(): Promise<void> {
  if (await prisma.systemSetting.findUnique({ where: { key: MARKER } })) return;
  if (!process.env.R2_PRIVATE_BUCKET_NAME) {
    logger.warn('Property documents are still on the public CDN: set R2_PRIVATE_BUCKET_NAME to move them');
    return;
  }

  const docs = await prisma.propertyDocument.findMany({
    select: {
      id: true,
      type: true,
      fileUrl: true,
      building: { select: { id: true, ref: true, slug: true, title: true } },
    },
  });

  let moved = 0;
  let relocated = 0;
  let skipped = 0;
  let failed = 0;
  for (const doc of docs) {
    try {
      const key = extractKeyFromUrl(doc.fileUrl);
      if (!key) {
        skipped++; // an external link, not a file we hold
        continue;
      }
      let finalKey = key;
      if (isDocumentKey(key)) {
        await movePublicToPrivate(key);
        moved++;
      } else {
        // An older key outside the documents folders: copy it into the
        // property's documents folder (which writes it to the private
        // bucket), then remove the public original.
        const type = sanitizeForPath(doc.type) || 'other';
        finalKey = `${propertyFolder(doc.building)}/documents/${type}/${path.basename(key)}`;
        if (!(await copyObject(key, finalKey))) {
          skipped++; // the file is gone already; leave the row as it is
          continue;
        }
        await deleteFile(key);
        relocated++;
      }
      const url = urlForKey(finalKey);
      if (url !== doc.fileUrl) {
        await prisma.propertyDocument.update({ where: { id: doc.id }, data: { fileUrl: url } });
      }
    } catch (err) {
      failed++;
      logger.error('Could not make a property document private', { documentId: doc.id, error: (err as Error).message });
    }
  }

  const summary = `${moved} moved to the private bucket, ${relocated} relocated from an older folder, ${skipped} skipped, ${failed} failed`;
  if (failed > 0) {
    logger.error(`Property documents: ${summary}. Will retry on next boot.`);
    return;
  }
  await prisma.systemSetting.create({
    data: {
      key: MARKER,
      value: { appliedAt: new Date().toISOString(), summary },
      category: 'migration',
      description: 'Property documents moved off the public CDN into the private bucket',
    },
  });
  logger.info(`Property documents: ${summary}`);
}

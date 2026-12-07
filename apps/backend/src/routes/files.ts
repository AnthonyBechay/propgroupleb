import express, { type Request, type Response, type Router } from 'express';
import { prisma } from '@propgroup/db';
import { getFileStream, isPrivateKey, isDocumentKey, extractKeyFromUrl, urlForKey } from '../services/upload.service.js';
import { asyncHandler } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { recordFileRead, storageUsageSnapshot } from '../utils/storage-usage.js';
import { movedTo } from '../utils/storage-moves.js';
import { authenticateToken, requireAdmin, optionalAuthenticateToken, isStaff } from '../middleware/auth.js';
import { Readable } from 'stream';

const router: Router = express.Router();

/**
 * GET /api/files/_usage
 * What the proxy below has served since this process started: by bucket, by
 * folder shape, by referer, and the most-read keys. Admin only. Part of the
 * storage migration's monitoring phase — see utils/storage-usage.ts.
 *
 * Registered before the catch-all on purpose, or `_usage` would be read as an
 * object key. (It lives under /api/files/ because the router is mounted
 * there: a sibling path such as /api/files-usage never reaches this router.)
 */
router.get('/_usage', authenticateToken, requireAdmin, (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(storageUsageSnapshot());
});

/**
 * GET /api/files/*
 * Public file proxy - serves R2 files through the backend.
 * This ensures files are accessible even when R2.dev public access is disabled.
 *
 * Supports:
 *   /api/files/properties/slug/images/file.jpg
 *   /api/files/documents/uuid.pdf
 *   etc.
 *
 * Caching: Files are cached for 1 year (immutable) since keys contain timestamps/UUIDs.
 */
router.get(
  '/*',
  asyncHandler(async (req: Request, res: Response) => {
    // Extract the file key from the URL path (everything after /api/files/)
    const key = req.params[0] || req.path.replace(/^\//, '');

    if (!key) {
      res.status(400).json({ error: 'File key is required' });
      return;
    }

    // Prevent path traversal
    if (key.includes('..') || key.startsWith('/')) {
      res.status(400).json({ error: 'Invalid file path' });
      return;
    }

    // Chat attachments are staff-only. Answer a stranger exactly as for a
    // file that doesn't exist, so the proxy doesn't confirm a key is real.
    // (The login cookie reaches this host from propgrouplb.com: same site.)
    const isPrivate = isPrivateKey(key);
    // A property document the team marked public (a floor plan, a brochure)
    // is served to anyone while it stays public; share links show them for
    // hidden properties too. Contracts and other private documents stay
    // staff-only.
    let publicDocument = false;
    if (isPrivate) {
      await new Promise<void>((resolve) => void optionalAuthenticateToken(req, res, () => resolve()));
      if (!isStaff(req) && isDocumentKey(key)) {
        publicDocument = !!(await prisma.propertyDocument.findFirst({
          where: { isPublic: true, fileUrl: { endsWith: `/${key}` } },
          select: { id: true },
        }));
      }
      if (!isStaff(req) && !publicDocument) {
        recordFileRead(key, 'not-found', req.get('referer'));
        res.status(404).json({ error: 'File not found' });
        return;
      }
    }

    try {
      // Forward Range header so byte-range requests work (video seeking,
      // PDF page-by-page loading in browser, resumable downloads).
      const range = req.headers['range'] as string | undefined;
      const result = await getFileStream(key, range);

      if (!result.Body) {
        recordFileRead(key, 'not-found', req.get('referer'));
        res.status(404).json({ error: 'File not found' });
        return;
      }
      recordFileRead(key, result.servedFrom, req.get('referer'));

      // --- Response headers ---
      if (result.ContentType) {
        res.setHeader('Content-Type', result.ContentType);
      }
      // For range responses R2 returns ContentRange, not ContentLength
      if (result.ContentRange) {
        res.setHeader('Content-Range', result.ContentRange);
      }
      if (result.ContentLength) {
        res.setHeader('Content-Length', result.ContentLength.toString());
      }
      if (result.ContentDisposition) {
        res.setHeader('Content-Disposition', result.ContentDisposition);
      }
      // Forward ETag so browsers can do conditional GET (If-None-Match)
      if (result.ETag) {
        res.setHeader('ETag', result.ETag);
      }
      // Tell clients we accept range requests
      res.setHeader('Accept-Ranges', 'bytes');
      if (publicDocument) {
        // Short and revalidated: hiding the document must take effect soon.
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.setHeader('Access-Control-Allow-Origin', '*');
      } else if (isPrivate) {
        // Never in a shared cache (Cloudflare, a proxy): it was served on a login.
        res.setHeader('Cache-Control', 'private, max-age=3600');
        res.setHeader('Vary', 'Cookie');
      } else {
        // Files are immutable — key contains timestamp + UUID
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.setHeader('Access-Control-Allow-Origin', '*');
      }

      // 206 Partial Content for range requests, 200 otherwise
      const statusCode = range && result.ContentRange ? 206 : 200;
      res.status(statusCode);

      // Stream the file body to the response
      const body = result.Body;
      if (body instanceof Readable) {
        body.pipe(res);
      } else if (body && typeof (body as any).transformToByteArray === 'function') {
        // AWS SDK v3 SdkStream
        const bytes = await (body as any).transformToByteArray();
        res.end(Buffer.from(bytes));
      } else {
        res.status(500).json({ error: 'Unable to stream file' });
      }
    } catch (err: any) {
      if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) {
        // Moved by the storage migration and cleaned up since: send the
        // browser to where it lives now (old WhatsApp links, search engines).
        let moved = await movedTo(key);
        // A file that has since become private (documents) is no longer on
        // the CDN address recorded at migration time: send it to the proxy.
        const movedKey = moved ? extractKeyFromUrl(moved) : null;
        if (moved && movedKey && isPrivateKey(movedKey)) moved = urlForKey(movedKey);
        if (moved) {
          recordFileRead(key, 'redirected', req.get('referer'));
          res.setHeader('Cache-Control', isPrivate ? 'private, max-age=3600' : 'public, max-age=86400');
          res.redirect(301, moved);
          return;
        }
        recordFileRead(key, 'not-found', req.get('referer'));
        res.status(404).json({ error: 'File not found' });
        return;
      }
      recordFileRead(key, 'error', req.get('referer'));
      logger.error('File proxy error', err);
      res.status(500).json({ error: 'Failed to retrieve file' });
    }
  })
);

// There was a GET /api/files-signed route here. It was never reachable — the
// router is mounted at /api/files, and Express does not route the sibling path
// /api/files-signed to it — and, had it worked, it would have handed anyone a
// signed link to any key, private ones included. Removed rather than fixed.

export default router;

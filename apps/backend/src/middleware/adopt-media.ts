import type { NextFunction, Request, Response } from 'express';
import { propertyOf } from './touch-listings.js';
import { adoptPropertyMedia } from '../utils/media-layout.js';

/**
 * After any successful admin write under /api/buildings or /api/units, move
 * media that was staged or attached from a chat into the property's own
 * folder (utils/media-layout.ts). Runs after the response, so a save is never
 * slower for it; it is a no-op (one query) when there is nothing to move.
 *
 * Creating a property (POST /api/buildings) has no id yet at this point — the
 * create handler calls adoptPropertyMedia itself.
 */
export function adoptMediaAfterEdit(kind: 'building' | 'unit') {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (req.method !== 'POST' && req.method !== 'PUT' && req.method !== 'PATCH') return next();
    let buildingId: string | null = null;
    try {
      buildingId = await propertyOf(kind, req.path.split('/')[1], req.body);
    } catch { /* not an id: leave it to the route */ }
    if (!buildingId) return next();

    res.on('finish', () => {
      if (res.statusCode < 200 || res.statusCode >= 300) return;
      void adoptPropertyMedia(buildingId!);
    });
    next();
  };
}

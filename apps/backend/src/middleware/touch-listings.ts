import type { NextFunction, Request, Response } from 'express';
import { prisma } from '@propgroup/db';
import { logger } from '../utils/logger.js';

/**
 * Both storefronts sort by "last modified": Lebanon by Listing.updatedAt,
 * Georgia by Building.updatedAt. A Prisma write only bumps the row it touches,
 * so a unit or photo edit left the listing where it was, and a price change
 * left the property where it was. After any successful admin write under
 * /api/buildings, /api/units or /api/listings, this bumps updatedAt on the
 * property and on every one of its listings, so all three move together.
 *
 * View counts don't count as edits: see countBuildingView in view-counting.ts.
 */
export function touchPropertyAfterEdit(kind: 'building' | 'unit' | 'listing') {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const id = req.path.split('/')[1];

    // Resolve the property before the handler runs: a deleted unit can't be looked up after.
    let buildingId: string | null = null;
    try {
      buildingId = await propertyOf(kind, id, req.body);
    } catch { /* not an id: leave it to the route */ }
    if (!buildingId) return next();

    res.on('finish', () => {
      if (res.statusCode < 200 || res.statusCode >= 300) return;
      const now = new Date();
      Promise.all([
        prisma.building.updateMany({ where: { id: buildingId! }, data: { updatedAt: now } }),
        prisma.listing.updateMany({
          where: { OR: [{ buildingId }, { unit: { buildingId } }] },
          data: { updatedAt: now },
        }),
      ]).catch((err) => logger.error('Failed to touch property after edit', err));
    });
    next();
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function propertyOf(kind: 'building' | 'unit' | 'listing', id: string | undefined, body: any): Promise<string | null> {
  if (kind === 'building') return id || null; // POST / creates one: it is new anyway
  if (kind === 'unit') {
    if (!id || id === 'mine') return null;
    return (await prisma.unit.findUnique({ where: { id }, select: { buildingId: true } }))?.buildingId ?? null;
  }
  if (!id) {
    // POST /api/listings: the new listing names its property or unit.
    if (typeof body?.buildingId === 'string' && body.buildingId) return body.buildingId;
    if (typeof body?.unitId === 'string' && body.unitId) {
      return (await prisma.unit.findUnique({ where: { id: body.unitId }, select: { buildingId: true } }))?.buildingId ?? null;
    }
    return null;
  }
  const l = await prisma.listing.findUnique({
    where: { id },
    select: { buildingId: true, unit: { select: { buildingId: true } } },
  });
  return l?.buildingId ?? l?.unit?.buildingId ?? null;
}

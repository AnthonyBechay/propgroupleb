import express, { type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { prisma } from '@propgroup/db';
import { authenticateToken, requireAdmin, logAdminAction, noCache } from '../middleware/auth.js';
import { asyncHandler } from '../utils/errors.js';
import { sendSuccess, sendCreated, sendNotFound, sendError } from '../utils/response.js';
import { countrySchema } from '../utils/market.js';
import type { AuthenticatedRequest } from '../types/index.js';

/**
 * The companies building the projects, picked on the property form. One record
 * is shared by all of a developer's projects, so a rename shows on every one.
 */
const router: Router = express.Router();

router.use(noCache, authenticateToken, requireAdmin);

const nameSchema = z.string().trim().min(1, 'Enter the developer’s name').max(120);

const SELECT = { id: true, name: true, _count: { select: { buildings: true } } } as const;

type Row = { id: string; name: string; _count: { buildings: number } };
const toRow = ({ id, name, _count }: Row) => ({ id, name, properties: _count.buildings });

const sameName = (name: string, exceptId?: string) =>
  prisma.developer.findFirst({
    where: { name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: SELECT,
  });

router.get('/', asyncHandler(async (_req: Request, res: Response) => {
  const rows = await prisma.developer.findMany({ select: SELECT, orderBy: { name: 'asc' } });
  sendSuccess(res, rows.map(toRow));
}));

router.post('/', asyncHandler(async (req: Request, res: Response) => {
  const data = z.object({ name: nameSchema, country: countrySchema.optional() }).parse(req.body);

  // Typing a name that is already there means that one, not a second copy.
  const existing = await sameName(data.name);
  if (existing) { sendSuccess(res, toRow(existing)); return; }

  const created = await prisma.developer.create({ data, select: SELECT });
  await logAdminAction('CREATE_DEVELOPER', 'developer', created.id, { name: created.name }, req as AuthenticatedRequest);
  sendCreated(res, toRow(created), 'Developer added');
}));

router.put('/:id', asyncHandler(async (req: Request, res: Response) => {
  const { name } = z.object({ name: nameSchema }).parse(req.body);
  const before = await prisma.developer.findUnique({ where: { id: req.params.id }, select: { name: true } });
  if (!before) { sendNotFound(res, 'Developer'); return; }
  if (await sameName(name, req.params.id)) {
    sendError(res, 409, 'Another developer already has this name. Pick it from the list instead.');
    return;
  }

  const updated = await prisma.developer.update({ where: { id: req.params.id }, data: { name }, select: SELECT });
  await logAdminAction('UPDATE_DEVELOPER', 'developer', updated.id, { from: before.name, to: name }, req as AuthenticatedRequest);
  sendSuccess(res, toRow(updated), 'Developer renamed');
}));

// The properties stay; they only lose the link.
router.delete('/:id', asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const existing = await prisma.developer.findUnique({ where: { id }, select: { name: true } });
  if (!existing) { sendNotFound(res, 'Developer'); return; }

  const [unlinked] = await prisma.$transaction([
    prisma.building.updateMany({ where: { developerId: id }, data: { developerId: null } }),
    prisma.developer.delete({ where: { id } }),
  ]);
  await logAdminAction('DELETE_DEVELOPER', 'developer', id, { name: existing.name, properties: unlinked.count }, req as AuthenticatedRequest);
  sendSuccess(res, { id }, 'Developer deleted');
}));

export default router;

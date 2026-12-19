import express, { type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { Prisma, prisma } from '@propgroup/db';
import { authenticateToken, requireCrm, logAdminAction, noCache } from '../middleware/auth.js';
import { asyncHandler } from '../utils/errors.js';
import { sendSuccess, sendCreated, sendNotFound, sendError, sendPaginated } from '../utils/response.js';
import { parsePagination, buildPaginationResponse } from '../utils/pagination.js';
import type { AuthenticatedRequest } from '../types/index.js';

/**
 * Admin → Client documents: a PDF put together for one client from any
 * properties. The browser builds the PDF; this stores what it prints.
 *
 * `content` belongs to the web app (apps/web/src/lib/client-document/model.ts).
 * Here it is only checked for its outline and size, so a new field in the
 * editor needs no backend change.
 */
const router: Router = express.Router();

router.use(noCache, authenticateToken, requireCrm);

const MAX_CONTENT_CHARS = 2_000_000;

const documentSchema = z.object({
  title: z.string().trim().min(1, 'Give the document a title').max(200),
  clientName: z.string().trim().max(200).optional().nullable(),
  leadId: z.string().max(60).optional().nullable(),
  content: z
    .object({
      version: z.number().int(),
      projects: z.array(z.object({ title: z.string().max(400) }).passthrough()).max(40, 'A document holds up to 40 properties'),
    })
    .passthrough()
    .refine((c) => JSON.stringify(c).length <= MAX_CONTENT_CHARS, 'This document is too large to save'),
});

const LIST_SELECT = {
  id: true,
  title: true,
  clientName: true,
  leadId: true,
  projectTitles: true,
  createdByName: true,
  createdAt: true,
  updatedAt: true,
} as const;

function toRow(body: z.infer<typeof documentSchema>) {
  return {
    title: body.title,
    clientName: body.clientName || null,
    leadId: body.leadId || null,
    content: body.content as Prisma.InputJsonValue,
    projectTitles: body.content.projects.map((p) => p.title),
  };
}

const author = (req: Request) => {
  const { user } = req as AuthenticatedRequest;
  return {
    createdById: user?.id ?? null,
    createdByName: [user?.firstName, user?.lastName].filter(Boolean).join(' ') || user?.email || null,
  };
};

const leadMissing = async (leadId?: string | null) =>
  Boolean(leadId) && !(await prisma.lead.findUnique({ where: { id: leadId! }, select: { id: true } }));

// GET /?search=&leadId=&page=&limit=
router.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const query = req.query as Record<string, string>;
    const { page, limit, skip } = parsePagination(query);
    const search = query.search?.trim();
    const where: Prisma.ClientDocumentWhereInput = {
      ...(query.leadId ? { leadId: query.leadId } : {}),
      ...(search
        ? {
            OR: [
              { title: { contains: search, mode: 'insensitive' } },
              { clientName: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.clientDocument.findMany({ where, select: LIST_SELECT, orderBy: { updatedAt: 'desc' }, skip, take: limit }),
      prisma.clientDocument.count({ where }),
    ]);
    sendPaginated(res, rows, buildPaginationResponse(page, limit, total));
  })
);

router.get(
  '/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const row = await prisma.clientDocument.findUnique({ where: { id: req.params.id } });
    if (!row) return sendNotFound(res, 'Document');
    sendSuccess(res, row);
  })
);

router.post(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const body = documentSchema.parse(req.body);
    if (await leadMissing(body.leadId)) return sendError(res, 400, 'That client no longer exists');
    const row = await prisma.clientDocument.create({ data: { ...toRow(body), ...author(req) }, select: LIST_SELECT });
    await logAdminAction('CREATE_CLIENT_DOCUMENT', 'client_document', row.id, { title: row.title, leadId: row.leadId, projects: row.projectTitles }, req);
    sendCreated(res, row);
  })
);

router.put(
  '/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const body = documentSchema.parse(req.body);
    const existing = await prisma.clientDocument.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!existing) return sendNotFound(res, 'Document');
    if (await leadMissing(body.leadId)) return sendError(res, 400, 'That client no longer exists');
    const row = await prisma.clientDocument.update({ where: { id: existing.id }, data: toRow(body), select: LIST_SELECT });
    await logAdminAction('UPDATE_CLIENT_DOCUMENT', 'client_document', row.id, { title: row.title, leadId: row.leadId, projects: row.projectTitles }, req);
    sendSuccess(res, row);
  })
);

/** A copy to adapt for someone else: same properties and edits, no client. */
router.post(
  '/:id/duplicate',
  asyncHandler(async (req: Request, res: Response) => {
    const source = await prisma.clientDocument.findUnique({ where: { id: req.params.id } });
    if (!source) return sendNotFound(res, 'Document');
    const row = await prisma.clientDocument.create({
      data: {
        title: source.title,
        // The greeting names the first client, so it does not travel.
        content: { ...(source.content as Prisma.JsonObject), intro: '' },
        projectTitles: source.projectTitles,
        ...author(req),
      },
      select: LIST_SELECT,
    });
    await logAdminAction('CREATE_CLIENT_DOCUMENT', 'client_document', row.id, { title: row.title, copiedFrom: source.id }, req);
    sendCreated(res, row);
  })
);

router.delete(
  '/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const row = await prisma.clientDocument.findUnique({ where: { id: req.params.id }, select: LIST_SELECT });
    if (!row) return sendNotFound(res, 'Document');
    await prisma.clientDocument.delete({ where: { id: row.id } });
    await logAdminAction('DELETE_CLIENT_DOCUMENT', 'client_document', row.id, { title: row.title, clientName: row.clientName }, req);
    sendSuccess(res, { id: row.id }, 'Document deleted');
  })
);

export default router;

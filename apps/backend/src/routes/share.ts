import express, { type Request, type Response, type Router } from 'express';
import { prisma } from '@propgroup/db';
import { authenticateToken, requireAdmin, logAdminAction } from '../middleware/auth.js';
import { asyncHandler } from '../utils/errors.js';
import { sendSuccess } from '../utils/response.js';
import { PROPERTY_DETAIL_INCLUDE } from '../utils/prisma-includes.js';
import type { AuthenticatedRequest } from '../types/index.js';

const router: Router = express.Router();

// Links to one property, sent to clients. The back office no longer makes new
// ones (Client documents replaced them); the ones already sent keep opening.

// DELETE /api/share/:token — revoke a scoped share
router.delete(
  '/:token',
  authenticateToken,
  requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const st = await prisma.shareToken.findUnique({ where: { token: req.params.token } });
    if (!st) {
      res.status(404).json({ error: 'Share token not found' });
      return;
    }
    await prisma.shareToken.update({
      where: { token: req.params.token },
      data: { revokedAt: new Date() },
    });
    await logAdminAction('REVOKE_SHARE_LINK', 'shareToken', req.params.token, { scope: st.scope }, authReq);
    sendSuccess(res, null, 'Share link revoked');
  })
);

// GET /api/share/:token — PUBLIC. Resolves scoped ShareToken rows.
router.get(
  '/:token',
  asyncHandler(async (req: Request, res: Response) => {
    const { token } = req.params;

    // Try new ShareToken table (supports unit / option scope)
    const st = await prisma.shareToken.findUnique({ where: { token } });
    if (st && !st.revokedAt && (!st.expiresAt || st.expiresAt > new Date())) {
      const building = await prisma.building.findUnique({
        where: { id: st.buildingId ?? '' },
        include: {
          ...PROPERTY_DETAIL_INCLUDE,
          documents: {
            where: {
              isPublic: true,
              // Scope documents: if sharing a unit, show project-level + that unit's;
              // if sharing an option, show project-level + that unit's + that option's.
              OR: st.scope === 'UNIT_OPTION'
                ? [
                    { unitId: null, unitOptionId: null }, // project-level
                    { unitId: st.unitId, unitOptionId: null }, // unit-level
                    { unitOptionId: st.unitOptionId! }, // option-level
                  ]
                : st.scope === 'UNIT'
                  ? [
                      { unitId: null, unitOptionId: null },
                      { unitId: st.unitId },
                    ]
                  : undefined,
            },
          },
        },
      });

      if (!building) {
        res.status(404).json({ error: 'Shared resource no longer available' });
        return;
      }

      // Return as "property" key for frontend compatibility
      sendSuccess(res, {
        property: building,
        share: {
          scope: st.scope,
          unitId: st.unitId,
          unitOptionId: st.unitOptionId,
        },
      });
      return;
    }

    // Legacy property-level share token: Building has no shareToken field
    res.status(404).json({ error: 'Share link is invalid or has been revoked' });
  })
);

export default router;

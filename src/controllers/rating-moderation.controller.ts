import { Request, Response } from "express";
import Joi from "joi";
import { getAdminTenant } from "../context/admin-tenant";
import prisma from "../lib/prisma";
import HttpError from "../utils/http-error";

function visibleRatings() {
  const tenant = getAdminTenant();
  if (tenant?.code !== "UK") throw new HttpError("UK ratings only", 404);
  // Requests created before tenant attribution use the client's tenant.
  return { hiddenAt: null, request: { OR: [
    { tenantId: tenant.id }, { tenantId: null, client: { tenantId: tenant.id } },
  ] } };
}

export default class RatingModerationCtrl {
  static async list(req: Request, res: Response) {
    const { value: page, error } = Joi.number().integer().min(1).max(1000000).default(1).validate(req.query.page);
    if (error) throw new HttpError("Invalid page", 400);
    const where = visibleRatings();
    const ratings = await prisma.engagementFeedback.findMany({
      where, skip: (page - 1) * 25, take: 26, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, rating: true, comment: true, createdAt: true,
        request: { select: { claims: { where: { outcome: "ENGAGED" }, select: { lawyer: { select: { name: true } } } } } } },
    });
    res.json({ ratings: ratings.slice(0, 25).map(({ request, ...row }) => ({
      ...row, lawyerName: request.claims[0]?.lawyer.name ?? null,
    })), hasMore: ratings.length > 25 });
  }

  static async hide(req: Request, res: Response) {
    const where = visibleRatings();
    const { error, value } = Joi.object({ reason: Joi.string().trim().min(1).max(500).required() }).required().validate(req.body);
    if (error) throw new HttpError("Enter a moderation reason of up to 500 characters", 400);
    const id = req.params.id;
    await prisma.$transaction(async tx => {
      const result = await tx.engagementFeedback.updateMany({ where: { ...where, id }, data: { hiddenAt: new Date() } });
      if (!result.count) throw new HttpError("Visible rating not found", 404);
      await tx.securityAuditEvent.create({ data: {
        action: "admin.rating.hidden", actorId: req.user.userId, tenantCode: "UK", adminTenantCode: "UK",
        targetType: "engagement_feedback", targetId: id, payload: { reason: value.reason },
      } });
    });
    res.sendStatus(204);
  }
}

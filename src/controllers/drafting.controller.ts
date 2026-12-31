import { Request, Response } from "express";
import Joi from "joi";
import { workspaceOf } from "../utils/workspace";
import HttpError from "../utils/http-error";
import DraftingSvc from "../services/drafting.service";
import { DRAFT_FIELD_MAX_CHARS } from "../constants/drafting-templates";

const requestSchema = Joi.object({
  templateKey: Joi.string().trim().max(100).required(),
  fields: Joi.object().pattern(Joi.string().max(64), Joi.string().allow("").max(DRAFT_FIELD_MAX_CHARS)).default({}),
  documentIds: Joi.array().items(Joi.string().uuid()).max(50).optional(),
  consultationId: Joi.string().uuid().optional(),
  uiLanguage: Joi.string().valid("en", "tl", "ko").optional(),
});

/** The "Draft a document" menu on a case (PH lawyer features plan, feature 11). */
export default class DraftingCtrl {
  /** GET /api/my-cases/:caseId/drafts/templates: the site's templates and what the form prefills from the case. */
  static async templates(req: Request, res: Response) {
    const ws = workspaceOf(req);
    const caseValues = await DraftingSvc.caseValues(req.params.caseId, ws, req.user.userId);
    return res.status(200).json({ templates: DraftingSvc.list(ws.tenantCode), caseValues });
  }

  /** POST /api/my-cases/:caseId/drafts: posts the draft request as a chat turn. 202, like a chat message. */
  static async request(req: Request, res: Response) {
    const { error, value } = requestSchema.validate(req.body ?? {});
    if (error) throw new HttpError(error.message, 400);
    const ws = workspaceOf(req);
    const result = await DraftingSvc.request(ws, ws.tenantCode, req.user.userId, req.params.caseId, value);
    return res.status(202).json(result);
  }
}

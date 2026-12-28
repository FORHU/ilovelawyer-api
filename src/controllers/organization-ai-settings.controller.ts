import { Request, Response } from "express";
import Joi from "joi";
import { firmIdOf } from "../utils/workspace";
import HttpError from "../utils/http-error";
import OrganizationAiSettingsSvc from "../services/organization-ai-settings.service";

const updateSchema = Joi.object({ maskPhIds: Joi.boolean().required() });

/** A firm's AI settings. Any member reads them; OWNER and ADMIN change them (organization.route.ts). */
export default class OrganizationAiSettingsCtrl {
  /** GET /api/organizations/:id/ai-settings */
  static async get(req: Request, res: Response) {
    const organizationId = firmIdOf(req);
    res.status(200).json(await OrganizationAiSettingsSvc.get(organizationId));
  }

  /** PUT /api/organizations/:id/ai-settings { maskPhIds } */
  static async update(req: Request, res: Response) {
    const { error, value } = updateSchema.validate(req.body ?? {});
    if (error) throw new HttpError(error.message, 400);
    const organizationId = firmIdOf(req);
    res.status(200).json(await OrganizationAiSettingsSvc.update(organizationId, req.user.userId, value));
  }
}

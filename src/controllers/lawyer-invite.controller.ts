import type { Request, Response } from "express";
import type { ObjectSchema } from "joi";
import LawyerInviteSvc from "../services/lawyer-invite.service";
import { getAdminTenant } from "../context/admin-tenant";
import { isLawyerCountry, type LawyerCountry } from "../constants/lawyer-application.constants";
import HttpError from "../utils/http-error";
import { bulkLawyerInviteSchema, createLawyerInviteSchema, listLawyerInvitesSchema, resendLawyerInviteSchema } from "../validation/admin.validation";

function validate<T>(schema: ObjectSchema<T>, input: unknown, options = {}): T {
  const { error, value } = schema.validate(input ?? {}, options);
  if (error) throw new HttpError(error.message, 400);
  return value;
}

/** The site an invite is for: the admin's tenant namespace when there is one (and a body naming
 * another is refused), else the body's. */
function siteOf(bodySite: LawyerCountry | undefined): LawyerCountry {
  const tenant = getAdminTenant();
  if (tenant) {
    if (bodySite && bodySite !== tenant.code) throw new HttpError("Tenant conflicts with the selected market", 400);
    if (!isLawyerCountry(tenant.code)) throw new HttpError("Lawyer invitations aren't available on this site", 404);
    return tenant.code;
  }
  if (!bodySite) throw new HttpError('"site" is required', 400);
  return bodySite;
}

/** A platform admin's invitations to lawyers (LawyerInviteSvc), and the sign-up page's public lookup. */
export default class LawyerInviteCtrl {
  /** GET /api/admin/lawyer-invites?site=&status=&page=&limit= */
  static async list(req: Request, res: Response) {
    const { site, status, page, limit } = validate(listLawyerInvitesSchema, req.query, { convert: true });
    const { data, total } = await LawyerInviteSvc.list({ site, status, page, limit });
    res.status(200).json({ data, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) });
  }

  /** POST /api/admin/lawyer-invites — body { email, site?, trialDays?, note? }. */
  static async create(req: Request, res: Response) {
    const value = validate(createLawyerInviteSchema, req.body);
    const invite = await LawyerInviteSvc.create({ ...value, site: siteOf(value.site) }, req.user.userId);
    res.status(201).json(invite);
  }

  /** POST /api/admin/lawyer-invites/bulk — body { emails, site?, trialDays?, note? }: 200 with a
   * result per address, even when some (or all) of them were refused. */
  static async createMany(req: Request, res: Response) {
    const value = validate(bulkLawyerInviteSchema, req.body);
    res.status(200).json(await LawyerInviteSvc.createMany({ ...value, site: siteOf(value.site) }, req.user.userId));
  }

  /** POST /api/admin/lawyer-invites/:id/resend — body { trialDays? }. */
  static async resend(req: Request, res: Response) {
    const { trialDays } = validate(resendLawyerInviteSchema, req.body);
    res.status(200).json(await LawyerInviteSvc.resend(req.params.id, { trialDays }, req.user.userId));
  }

  /** POST /api/admin/lawyer-invites/:id/revoke */
  static async revoke(req: Request, res: Response) {
    res.status(200).json(await LawyerInviteSvc.revoke(req.params.id, req.user.userId));
  }

  /** GET /api/lawyer-invites/:token: public, no auth — the sign-up page's own lookup. */
  static async lookup(req: Request, res: Response) {
    res.set("Cache-Control", "no-store");
    res.status(200).json(await LawyerInviteSvc.lookup(req.params.token));
  }
}

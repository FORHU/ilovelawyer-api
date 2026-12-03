import { Request, Response } from "express";
import type { ObjectSchema } from "joi";
import CaseLawyerInviteSvc from "../services/case-lawyer-invite.service";
import type { PreviewResult } from "../services/case-lawyer-invite.service";
import HttpError from "../utils/http-error";
import { caseLawyerInviteCaseSchema, createEmailInviteSchema, startPreviewSchema } from "../validation/case-lawyer-invite.validation";
import { setRefreshTokenCookie } from "../utils/refreshTokenCookie";

function validate<T>(schema: ObjectSchema<T>, input: unknown): T {
  const { error, value } = schema.validate(input, { stripUnknown: true, convert: true });
  if (error) throw new HttpError(error.message, 400);
  return value;
}

/** HTTP status for each of startPreview's error outcomes — 404 for a token that never resolves
 * to anything showable, 409 for one that did but is now in the wrong state, 400 for the one the
 * caller can recover from by asking for an email and retrying. */
const PREVIEW_ERROR_STATUS: Record<Extract<PreviewResult, { error: string }>["error"], number> = {
  INVITE_NOT_FOUND: 404,
  INVITE_ALREADY_USED: 409,
  INVITE_EXPIRED: 409,
  INVITE_REVOKED: 409,
  INVITE_EMAIL_MISMATCH: 403,
  EMAIL_REQUIRED: 400,
  CASE_NOT_FOUND: 404,
};

/** The client app's own-lawyer invites (/api/client/lawyer-invites), plus the public signup lookup
 * (/api/case-lawyer-invites/:token). Thin: every ownership and status check is CaseLawyerInviteSvc's. */
export default class CaseLawyerInviteCtrl {
  static async getCurrent(req: Request, res: Response) {
    const { caseId } = validate(caseLawyerInviteCaseSchema, req.query);
    res.status(200).json(await CaseLawyerInviteSvc.getCurrentForCase(req.user.userId, caseId));
  }

  static async createLink(req: Request, res: Response) {
    const { caseId } = validate(caseLawyerInviteCaseSchema, req.body);
    res.status(201).json(await CaseLawyerInviteSvc.createLinkInvite(req.user.userId, caseId));
  }

  static async createEmail(req: Request, res: Response) {
    const { caseId, email } = validate(createEmailInviteSchema, req.body);
    res.status(201).json(await CaseLawyerInviteSvc.createEmailInvite(req.user.userId, caseId, email));
  }

  static async revoke(req: Request, res: Response) {
    const { caseId } = validate(caseLawyerInviteCaseSchema, req.body);
    await CaseLawyerInviteSvc.revoke(req.user.userId, caseId);
    res.status(204).end();
  }

  /** GET /api/case-lawyer-invites/:token: public, no auth — the signup page's own lookup. */
  static async lookup(req: Request, res: Response) {
    res.status(200).json(await CaseLawyerInviteSvc.lookupForSignup(req.params.token));
  }

  /** POST /api/case-lawyer-invites/:token/preview: public, no auth — builds or reuses the guest
   * preview and signs the browser in as it. startPreview never throws for its own enumerated
   * outcomes; this is where those become the HTTP response its caller actually sees. The
   * refreshToken goes out the same way every other sign-in response sends it — the httpOnly
   * cookie, never the JSON body — so the browser's silent-refresh flow works on a preview guest
   * exactly like it does on a real account. */
  static async preview(req: Request, res: Response) {
    const { email } = validate(startPreviewSchema, req.body);
    const result = await CaseLawyerInviteSvc.startPreview(req.params.token, email);
    if ("error" in result) {
      throw new HttpError("This invite can't be used right now.", PREVIEW_ERROR_STATUS[result.error], result.error);
    }
    setRefreshTokenCookie(res, result.refreshToken, true);
    res.status(200).json({ accessToken: result.accessToken, caseId: result.caseId });
  }
}

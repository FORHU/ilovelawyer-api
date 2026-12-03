import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { isFreeConsultationRoute } from "../markets/kr/free-consultation-routes";
import PlanGateSvc from "../services/plan-gate.service";
import AuthRepo from "../repositories/auth.repository";
import { ACCESS_TOKEN_SECRET } from "../config";

/** Still open to a lawyer held by verify before plan: signing in and out, their own account
 * (profile, Lawyer Application, plan gate, solo, card on file, deletion, export), consents, setting
 * up their firm and its card (organizations), choosing and paying for a plan (payment-plans,
 * billing), and what the application form and the app shell read (practice areas, jurisdictions,
 * notifications). */
const HELD_OPEN = /^\/api(?:\/v1)?\/(?:auth|health|users\/me|consents|organizations|payment-plans|billing|practice-areas|jurisdictions|notifications)(?:\/|$)/;

/** A previewOnly account's own read paths (invited-lawyer-preview plan, T7): Studio/Terminal's
 * case data and the Library. Checked only for a GET/HEAD already outside HELD_OPEN, and only for
 * a previewOnly account, so this never touches the read cost of an ordinary request. Without it
 * the signup-to-verified window is a dead end: a brand-new lawyer who just redeemed their invite
 * is held by verifyBeforePlan like any other, and this gate would otherwise bounce them off the
 * very case they signed up to see. Writes stay refused regardless — previewOnlyDenyWrites, mounted
 * ahead of this one, already answers those. */
const PREVIEW_READ_ALLOWED = /^\/api(?:\/v1)?\/(?:my-cases|terminal|law)(?:\/|$)/;

/** Verify before plan (PlanGateSvc), enforced for the whole API: while a UK solo lawyer or founder
 * waits for their application's verification, or hasn't chosen a plan yet, every request outside
 * HELD_OPEN answers 403 VERIFICATION_REQUIRED or PLAN_NOT_CHOSEN, reads included. Mounted ahead of
 * every router, so it reads the token itself; a request without a valid one passes through for the
 * router's own checks to deal with. */
export async function planGate(req: Request, _res: Response, next: NextFunction) {
  try {
    if (req.method === "OPTIONS") return next();
    const path = `${req.baseUrl}${req.path}`.replace(/\/$/, "");
    if (HELD_OPEN.test(path)) return next();
    const token = req.headers.authorization?.split(" ")[1];
    if (!token) return next();
    let userId: string | undefined;
    try {
      userId = (jwt.verify(token, ACCESS_TOKEN_SECRET) as { userId?: string }).userId;
    } catch {
      return next();
    }
    if (userId) {
      const maybePreviewRead = (req.method === "GET" || req.method === "HEAD") && PREVIEW_READ_ALLOWED.test(path);
      if (maybePreviewRead && (await AuthRepo.isPreviewOnly(userId))) return next();
      await PlanGateSvc.assertOpenForRequest(userId, isFreeConsultationRoute(req.method, path));
    }
    next();
  } catch (err) {
    next(err);
  }
}

import type { Request, Response, NextFunction } from "express";
import HttpError from "../utils/http-error";

/**
 * Quotations are removed: a lawyer no longer quotes and a client no longer accepts or rejects one.
 * The client chooses one lawyer, and the lawyer approves the case (ClientRequestLawyerSvc.approve).
 * A fixed rule, not a setting. It sits on the routes that make or answer a quote (create, send,
 * withdraw, accept, reject, and the older confirm/decline that do the same), so it answers before the
 * body is read. What an accepted or paid quote still needs (paying it, refunds, closing, the Stripe
 * handlers, the sweeps) is not behind it.
 */
export default function quotationsRemoved(_req: Request, _res: Response, next: NextFunction) {
  next(new HttpError("Quotes are no longer used. The client chooses a lawyer, and the lawyer approves the case.", 409, "QUOTATIONS_REMOVED"));
}

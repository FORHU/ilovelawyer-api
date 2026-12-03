import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import AuthRepo from "../repositories/auth.repository";
import HttpError from "../utils/http-error";
import { ACCESS_TOKEN_SECRET } from "../config";
import { AI_READS } from "./free-credit.middleware";

/** Server-side enforcement for an invited-lawyer-preview guest (User.previewOnly): refuses every
 * non-GET request and every AI_READS GET (a read verb that still spends AI, like
 * /my-cases/:id/export) outright, 403. Everything else — the case snapshot, documents, the
 * terminal panes, the library — reads through untouched.
 *
 * The app's own view-only hook (useCanContributeToCase) is deliberately not where this lives:
 * it's wired into only some panes, and it returns true while permissions are still loading, so a
 * guest would briefly see live write affordances. This is the one place that can't be bypassed by
 * a route anyone forgets to gate — deny-by-default, mounted ahead of every router beside
 * freeCreditLimit, so a route added next year is covered without anyone remembering this feature
 * existed.
 *
 * Mounted ahead of validSession, so it reads the token itself; a request with no token, or one
 * that doesn't verify, passes through for the router's own auth checks to deal with. */
export async function previewOnlyDenyWrites(req: Request, _res: Response, next: NextFunction) {
  try {
    const path = `${req.baseUrl}${req.path}`.replace(/\/$/, "");
    const aiRead = AI_READS.some((r) => r.test(path));
    const isGet = req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS";
    if (isGet && !aiRead) return next();

    const token = req.headers.authorization?.split(" ")[1];
    if (!token) return next();
    let userId: string | undefined;
    try {
      userId = (jwt.verify(token, ACCESS_TOKEN_SECRET) as { userId?: string }).userId;
    } catch {
      return next();
    }
    if (!userId) return next();

    if (await AuthRepo.isPreviewOnly(userId)) {
      throw new HttpError("Create an account to use this.", 403, "PREVIEW_RESTRICTED");
    }
    next();
  } catch (err) {
    next(err);
  }
}

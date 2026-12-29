import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import prisma from "../lib/prisma";
import HttpError from "../utils/http-error";
import { ACCESS_TOKEN_SECRET } from "../config";

/** What a blocked account still reaches: signing out and refreshing (auth), the health check, and
 * reading its own account (GET /users/me), which the lawyer app reads to show its "account
 * blocked" screen. */
const OPEN_WHILE_BLOCKED = /^\/api(?:\/v1)?\/(?:auth|health)(?:\/|$)/;
const OWN_ACCOUNT = /^\/api(?:\/v1)?\/users\/me$/;

/** How long one process trusts an account's status before reading it again. A block takes effect
 * within this, on every instance; the instance that made the change forgets it at once. */
const STATUS_TTL_MS = 30_000;
const statusCache = new Map<string, { status: string; readAt: number }>();

/** Drops the cached status of an account whose approvalStatus just changed (AdminSvc). */
export function forgetAccountStatus(userId: string) {
  statusCache.delete(userId);
}

async function statusOf(userId: string): Promise<string | null> {
  const cached = statusCache.get(userId);
  if (cached && Date.now() - cached.readAt < STATUS_TTL_MS) return cached.status;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { approvalStatus: true } });
  if (!user) return null;
  if (statusCache.size > 50_000) statusCache.clear();
  statusCache.set(userId, { status: user.approvalStatus, readAt: Date.now() });
  return user.approvalStatus;
}

/** Blocking an account in ilovelawyer-admin (AdminSvc.block) ends its sessions, but nothing stopped
 * it from signing in again: the session token carries no status, and no route read it. Mounted
 * ahead of every router, like planGate, so it reads the token itself; a request without a valid
 * one passes through for the router's own checks. */
export async function blockedAccountGate(req: Request, _res: Response, next: NextFunction) {
  try {
    if (req.method === "OPTIONS") return next();
    const path = `${req.baseUrl}${req.path}`.replace(/\/$/, "");
    if (OPEN_WHILE_BLOCKED.test(path) || (req.method === "GET" && OWN_ACCOUNT.test(path))) return next();
    const token = req.headers.authorization?.split(" ")[1];
    if (!token) return next();
    let userId: string | undefined;
    try {
      userId = (jwt.verify(token, ACCESS_TOKEN_SECRET) as { userId?: string }).userId;
    } catch {
      return next();
    }
    if (userId && (await statusOf(userId)) === "BLOCKED") {
      throw new HttpError("This account has been blocked. Contact ilovelawyer support if you think this is a mistake.", 403, "ACCOUNT_BLOCKED");
    }
    next();
  } catch (err) {
    next(err);
  }
}

import { NextFunction, Request, Response } from "express";
import prisma from "../lib/prisma";
import HttpError from "../utils/http-error";

/** Lets only lawyer-app accounts (LAWYER, or ADMIN) through: the session token carries no role,
 * so it is read here. The client app's accounts (role USER) get 403: they have /api/client.
 * Sign-in already refuses a client in the lawyer app (WRONG_APP), but a client's own token reached
 * every lawyer router, so it runs on each of them after validSession (cases, chat, Studio, the
 * Terminal, documents, billing and the rest the lawyer app calls). */
export default async function requireLawyer(req: Request, _res: Response, next: NextFunction) {
  const user = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { role: true } });
  if (!user || (user.role !== "LAWYER" && user.role !== "ADMIN")) {
    throw new HttpError("Only lawyer accounts can use this", 403, "LAWYER_ONLY");
  }
  next();
}

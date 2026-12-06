import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { nativeClientTenant } from "../utils/native-client";
import LawyerAddendumSvc from "../services/lawyer-addendum.service";
import { SECRET_KEY, ACCESS_TOKEN_SECRET } from "../config";

const sessionMiddleware = (req: Request, res: Response, next: NextFunction) => {
  const scopedAuth = req.headers["scoped-auth"];
  if (scopedAuth && scopedAuth === SECRET_KEY) return next();

  const authorization = req.headers["authorization"];
  const token = authorization && authorization.split(" ")[1];
  if (!token) return res.status(401).json({ message: "Unauthorized" });

  jwt.verify(token, ACCESS_TOKEN_SECRET, (err: any, user: any) => {
    if (err) return res.status(401).json({ message: "Authorization token expired" });
    if (user.nativeTenant || req.headers["x-client-tenant"] !== undefined) {
      try {
        if (nativeClientTenant(req) !== user.nativeTenant) return res.status(401).json({ message: "Invalid native session" });
      } catch {
        return res.status(401).json({ message: "Invalid native session" });
      }
    }
    req.user = user;
    // Account/setup and billing stay available while an agreement is due. All case, file,
    // collaboration and AI routes use the same authenticated session middleware.
    const path = `${req.baseUrl}${req.path}`.replace(/\/$/, "");
    const accountOnly = /^\/api(?:\/v1)?\/(?:auth|consents|billing|payment-plans|practice-areas|jurisdictions|users\/me)(?:\/|$)/i;
    const orgSetup = /^\/api(?:\/v1)?\/organizations(?:\/(?:invites\/me|portfolio))?$/i;
    if (!LawyerAddendumSvc.document() || accountOnly.test(path) || orgSetup.test(path)) return next();
    LawyerAddendumSvc.assertAccepted(user.userId).then(() => next(), next);
  });
};

export default sessionMiddleware;

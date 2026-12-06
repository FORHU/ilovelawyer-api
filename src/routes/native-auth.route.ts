import express from "express";
import rateLimit from "express-rate-limit";
import AuthSvc from "../services/auth.service";
import asyncHandler from "../utils/async-handler";
import HttpError from "../utils/http-error";
import { nativeClientTenant } from "../utils/native-client";
import { loginSchema } from "../validation/auth.validation";

const router = express.Router();
router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, skipSuccessfulRequests: true });

router.post("/login", loginLimit, asyncHandler(async (req, res) => {
  const tenantCode = nativeClientTenant(req);
  const { value, error } = loginSchema.validate(req.body ?? {}, { convert: false });
  if (error || value.caseInviteToken !== undefined) throw new HttpError("Invalid native login details", 400);
  const remember = value.remember === true;
  const session = await AuthSvc.login(value.email, value.password, remember, tenantCode, undefined, tenantCode);
  if (!session.user) throw new HttpError("Invalid native session", 401);
  return res.json({ user: { id: session.user.id, role: "USER" }, tenantCode, remember,
    accessToken: session.accessToken, refreshToken: session.refreshToken });
}));

function refreshCredential(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 4096) throw new HttpError("Invalid or expired refresh token", 401);
  return value;
}

router.post("/refresh", asyncHandler(async (req, res) => {
  const tenant = nativeClientTenant(req);
  return res.json(await AuthSvc.refreshNative(refreshCredential(req.body?.refreshToken), tenant));
}));

router.post("/logout", asyncHandler(async (req, res) => {
  const tenant = nativeClientTenant(req);
  const previous = refreshCredential(req.body?.refreshToken);
  await AuthSvc.logoutNative(previous, tenant);
  return res.json({ message: "Logged out successfully" });
}));

export default router;

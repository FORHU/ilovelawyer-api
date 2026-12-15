import express from "express";
import rateLimit from "express-rate-limit";
import AuthSvc from "../services/auth.service";
import asyncHandler from "../utils/async-handler";
import HttpError from "../utils/http-error";
import { nativeClientTenant } from "../utils/native-client";
import AuthRepo from "../repositories/auth.repository";
import {
  forgotPasswordSchema,
  googleLinkSchema,
  googleLoginSchema,
  loginSchema,
  resetPasswordSchema,
  sendOtpSchema,
  signupSchema,
  updateRequiredPasswordSchema,
  validateResetTokenSchema,
  verifyOtpSchema,
} from "../validation/auth.validation";

const router = express.Router();
router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, skipSuccessfulRequests: true });
// Each of these can send an email, so successful calls count too.
const mailLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20 });

router.post("/login", loginLimit, asyncHandler(async (req, res) => {
  const tenantCode = nativeClientTenant(req);
  const { value, error } = loginSchema.validate(req.body ?? {}, { convert: false });
  if (error || value.caseInviteToken !== undefined) throw new HttpError("Invalid native login details", 400);
  const remember = value.remember === true;
  const session = await AuthSvc.login(value.email, value.password, remember, tenantCode, undefined, tenantCode);
  return res.json(nativeSession(session, tenantCode, remember));
}));

function nativeSession(
  session: { user: { id: string } | null; accessToken: string; refreshToken: string },
  tenantCode: string,
  remember: boolean,
) {
  if (!session.user) throw new HttpError("Invalid native session", 401);
  return { user: { id: session.user.id, role: "USER" }, tenantCode, remember,
    accessToken: session.accessToken, refreshToken: session.refreshToken };
}

/** Google sign-in and sign-up from the native Google SDK's ID token. Same steps as the web's
 * /auth/google: 409 GOOGLE_LINK_REQUIRED (with the account's email) when a password account owns
 * the address, then /google/link; 428 AGE_CONFIRMATION_REQUIRED for a new KR account without
 * confirmedAdult. The app has no separate Terms step for Google, so it always sends acceptedTerms
 * (the screen shows the Terms beside the button), as the web does. */
router.post("/google", loginLimit, asyncHandler(async (req, res) => {
  const tenantCode = nativeClientTenant(req);
  const { value, error } = googleLoginSchema.validate(req.body ?? {}, { convert: false });
  if (error || value.caseInviteToken !== undefined) throw new HttpError("Invalid native Google sign-in details", 400);
  const remember = value.remember === true;
  const session = await AuthSvc.loginWithGoogle(value.idToken, remember, tenantCode, value.acceptedTerms === true,
    undefined, value.confirmedAdult === true, tenantCode);
  return res.json({ ...nativeSession(session, tenantCode, remember), isNewAccount: session.isNewAccount });
}));

router.post("/google/link", loginLimit, asyncHandler(async (req, res) => {
  const tenantCode = nativeClientTenant(req);
  const { value, error } = googleLinkSchema.validate(req.body ?? {}, { convert: false });
  if (error) throw new HttpError("Invalid native Google link details", 400);
  const remember = value.remember === true;
  const session = await AuthSvc.linkGoogle(value.idToken, value.password, remember, tenantCode, tenantCode);
  return res.json(nativeSession(session, tenantCode, remember));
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

/* Account steps for the app's sign-up, verify-email, forgot/reset-password and forced
 * password-update screens. Same rules as the web routes in auth.route.ts, except that the market
 * comes from X-Client-Tenant (a native request has no Origin to read it from), and nothing here
 * leaves a session behind: where the shared service signs the account in, that web session is
 * deleted at once, and the app asks the client to sign in through /login. */

function body<T>(schema: { validate(value: unknown): { value: T; error?: unknown } }, input: unknown): T {
  const { value, error } = schema.validate(input ?? {});
  if (error) throw new HttpError("Check the information and try again.", 400);
  return value;
}

router.post("/signup", mailLimit, asyncHandler(async (req, res) => {
  const tenantCode = nativeClientTenant(req);
  const v = body<{ username: string; email: string; password: string; name?: string; acceptedTerms?: boolean; confirmedAdult?: boolean }>(
    signupSchema, req.body);
  await AuthSvc.signup(v.username, v.email, v.password, v.name ?? "", tenantCode, v.acceptedTerms === true, v.confirmedAdult === true);
  return res.status(201).json({ message: "Account created. Verify your email to sign in." });
}));

router.post("/send-otp", mailLimit, asyncHandler(async (req, res) => {
  nativeClientTenant(req);
  const { email } = body<{ email: string }>(sendOtpSchema, req.body);
  return res.json(await AuthSvc.sendOtp(email));
}));

router.post("/verify-otp", loginLimit, asyncHandler(async (req, res) => {
  nativeClientTenant(req);
  const v = body<{ email: string; code: string; caseInviteToken?: string }>(verifyOtpSchema, req.body);
  if (v.caseInviteToken !== undefined) throw new HttpError("Check the information and try again.", 400);
  const { refreshToken } = await AuthSvc.verifyOtp(v.email, v.code);
  await AuthRepo.deleteByRefreshToken(refreshToken);
  return res.json({ verified: true });
}));

router.post("/forgot-password", mailLimit, asyncHandler(async (req, res) => {
  nativeClientTenant(req);
  const { email } = body<{ email: string }>(forgotPasswordSchema, req.body);
  // No request origin: the emailed link points at the client app on the account's own site.
  return res.json(await AuthSvc.forgotPassword(email, null));
}));

router.get("/reset-password/validate", asyncHandler(async (req, res) => {
  nativeClientTenant(req);
  const { token } = body<{ token: string }>(validateResetTokenSchema, { token: req.query.token });
  return res.json({ valid: await AuthSvc.validateResetToken(token) });
}));

router.post("/reset-password", loginLimit, asyncHandler(async (req, res) => {
  nativeClientTenant(req);
  const v = body<{ token: string; password: string }>(resetPasswordSchema, req.body);
  const { refreshToken } = await AuthSvc.resetPassword(v.token, v.password);
  await AuthRepo.deleteByRefreshToken(refreshToken);
  return res.json({ message: "Password changed. Sign in with your new password." });
}));

router.post("/update-required-password", loginLimit, asyncHandler(async (req, res) => {
  const tenantCode = nativeClientTenant(req);
  const v = body<{ email: string; currentPassword: string; newPassword: string }>(updateRequiredPasswordSchema, req.body);
  const { refreshToken } = await AuthSvc.updateRequiredPassword(v.email, v.currentPassword, v.newPassword, false, tenantCode);
  await AuthRepo.deleteByRefreshToken(refreshToken);
  return res.json({ message: "Password changed. Sign in with your new password." });
}));

export default router;

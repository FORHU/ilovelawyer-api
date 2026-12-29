import bcrypt from "bcrypt";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { Prisma, Role } from "@prisma/client";
import AuthRepo from "../repositories/auth.repository";
import PushDeviceRepo from "../repositories/push-device.repository";
import OrganizationMemberRepo from "../repositories/organization-member.repository";
import OrganizationEmailInviteRepo from "../repositories/organization-email-invite.repository";
import LawyerInviteSvc from "./lawyer-invite.service";
import TenantRepo from "../repositories/tenant.repository";
import TenantSettingSvc from "./tenant-setting.service";
import PaymentPlanSvc from "./payment-plan.service";
import loginToken from "../utils/loginToken";
import AvatarSvc from "./avatar.service";
import AccountDeletionSvc from "./account-deletion.service";
import CaseLawyerInviteSvc, { type RedeemResult } from "./case-lawyer-invite.service";
import SecurityAuditSvc from "./security-audit.service";
import AuditSvc, { AuditAction } from "./audit.service";
import GoogleCalendarSvc from "./google-calendar.service";
import verifyGoogleToken, { verifyGoogleIdToken } from "../utils/googleToken";
import HttpError from "../utils/http-error";
import { sendEmail } from "../utils/mailer";
import { renderTemplate } from "../utils/template";
import logger from "../utils/logger";
import { isTenantCode, type TenantCode } from "../types/tenant-code";
import { REFRESH_TOKEN_SECRET, REFRESH_TOKEN_EXPIRY_DAYS } from "../config";
import { clientOriginForSite, emailLinkOriginForAccount } from "../utils/tenant-host";
import { currentClientApp, roleForClientApp } from "../utils/client-app";
import {
  BCRYPT_SALT_ROUNDS,
  OTP_EXPIRY_MS,
  EMAIL_VERIFICATION_EXPIRY_MS,
  EMAIL_VERIFICATION_RESEND_COOLDOWN_MS,
  EMAIL_VERIFICATION_MAX_ATTEMPTS,
  SIGN_IN_CODE_EXPIRY_MS,
  SIGN_IN_CODE_RESEND_COOLDOWN_MS,
  SIGN_IN_CODE_MAX_ATTEMPTS,
  GOOGLE_PHOTO_SIGNUP_WAIT_MS,
  DEFAULT_CLIENT_TENANT_CODE,
  CLIENT_SITE_NAMES,
  VERIFY_BEFORE_PLAN_TENANTS,
  termsVersionFor, publishedNoticeVersion,
  AGE_CONFIRMATION_VERSION, requiresAgeConfirmation,
} from "../constants";
import { generateOtpCode, duplicateEmailMessage, isGoogleSsoAccount, isUniqueViolation, normalizeEmail } from "../utils/auth.utils";

export default class AuthSvc {
  static async signup(
    username: string,
    email: string,
    password: string,
    name: string,
    requestTenantCode: TenantCode | null = null,
    acceptedTerms = false,
    confirmedAdult = false,
  ) {
    email = normalizeEmail(email);
    const role = roleForClientApp(currentClientApp());
    const tenantCode = AuthSvc.signupTenantCode(role, requestTenantCode);
    const ageConfirmationVersion = AuthSvc.ageConfirmationVersionFor(role, tenantCode, confirmedAdult);
    if (ageConfirmationVersion === undefined) {
      throw new HttpError("Please confirm you are 18 or older.", 400, "AGE_CONFIRMATION_REQUIRED");
    }

    const existingUser = await AuthRepo.findByEmail(email);
    if (existingUser) {
      throw AuthSvc.signupEmailConflict(existingUser, role, tenantCode);
    }

    const existingUsername = await AuthRepo.findByUsername(username);
    if (existingUsername) {
      throw new HttpError("Username already in use", 409);
    }

    const hashedPassword = await bcrypt.hash(password, BCRYPT_SALT_ROUNDS);

    // Unlike Organization creation, an unresolved origin (local dev, direct API calls)
    // never blocks a lawyer signup — the account is just created without a Tenant link, same as
    // login/refresh's existing "let it through" handling of an unresolved Tenant code.
    const tenantId = tenantCode ? await TenantRepo.findIdByCode(tenantCode) : null;
    // A lawyer starts on the tenant's default tier (never charged until checkout-at-signup exists)
    // — with no tier at all, AccountLimitsSvc would lock the account before its first message.
    const paymentPlanId = role === "LAWYER" && tenantId ? await PaymentPlanSvc.defaultIdForTenant(tenantId) : null;

    let user;
    try {
      // acceptedTerms is optional on the wire for now (signupSchema) so an app build that
      // predates it can still sign up — the frontend already gates signup on the Terms dialog.
      // Recorded whenever it's sent; make it required once every client sends it.
      user = await AuthRepo.createUser({
        username,
        email,
        password: hashedPassword,
        name,
        role,
        tenantId,
        paymentPlanId,
        termsVersion: acceptedTerms ? termsVersionFor(role, tenantCode) : null,
        privacyNoticeVersion: publishedNoticeVersion(role, tenantCode),
        verifyBeforePlan: AuthSvc.verifiesBeforePlan(role, tenantCode),
        ageConfirmationVersion,
      });
    } catch (err) {
      // The findByEmail/findByUsername checks above aren't atomic with this insert — a
      // concurrent signup for the same email (a double-submit, or a retry racing the request
      // that created the row in the first place) can slip past both and hit the unique
      // constraint here instead. Without this, that's an uncaught PrismaClientKnownRequestError,
      // which error-handler.middleware.ts has no special case for and turns into a bare 500 —
      // this makes it the same clean 409 the pre-check above already gives a non-racing caller.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        const winner = await AuthRepo.findByEmail(email);
        if (winner) throw AuthSvc.signupEmailConflict(winner, role, tenantCode);
        throw new HttpError("Email already in use", 409);
      }
      throw err;
    }

    // No "thanks for signing up" here (#1083): a lawyer gets it once they submit their Lawyer
    // Application (LawyerProfileSvc.update), not alongside the verification code.

    await SecurityAuditSvc.record({ action: "auth.signup", actorId: user.id, payload: { method: "password" } });
    return user;
  }

  /** The Tenant a new account is created under: the site they signed up on, from its host (a
   * lawyer's ph./uk./kr. subdomain, a client's uk-/ph-/kr-client host; resolveTenantCodeFromRequest).
   * A client account always gets one: DEFAULT_CLIENT_TENANT_CODE (UK) when the request names none. */
  private static signupTenantCode(role: Role, requestTenantCode: TenantCode | null): TenantCode | null {
    return role === "USER" ? (requestTenantCode ?? DEFAULT_CLIENT_TENANT_CODE) : requestTenantCode;
  }

  /** The 18+ wording version to store on a new account (with ageConfirmedAt), null when there's
   * nothing to record, or undefined when it must confirm and didn't: the caller refuses then.
   * A client's confirmation is recorded on every site (the web client asks it on UK, PH and KR);
   * only a KR client must send it (requiresAgeConfirmation), so a UK/PH sign-up without it (the
   * mobile app, a Google sign-up from Sign In) still goes through. A lawyer's is ignored. */
  private static ageConfirmationVersionFor(role: Role, tenantCode: TenantCode | null, confirmedAdult: boolean): string | null | undefined {
    if (role !== "USER") return null;
    if (confirmedAdult) return AGE_CONFIRMATION_VERSION;
    return requiresAgeConfirmation(role, tenantCode) ? undefined : null;
  }

  /** Verify before plan (PlanGateSvc) holds new lawyers on the UK and KR sites: there the Lawyer
   * Application is the bar check. On PH it's a badge. */
  static verifiesBeforePlan(role: Role, tenantCode: TenantCode | null): boolean {
    return role === "LAWYER" && !!tenantCode && VERIFY_BEFORE_PLAN_TENANTS.has(tenantCode);
  }

  /** The 409 for a signup whose email already has an account. An email registered in the lawyer
   * app can't become a client account, and the client app says so (EMAIL_REGISTERED_AS_LAWYER)
   * instead of the generic message, so the person knows to use another address rather than
   * trying Sign In or Recover there, which WRONG_APP would refuse. The reverse direction — a
   * client's email used in the lawyer app — keeps the generic message. */
  private static signupEmailConflict(
    existing: { role: Role; tenant: { code: string; name: string } | null },
    role: Role,
    requestTenantCode: TenantCode | null,
  ): HttpError {
    if (role === "USER" && existing.role === "LAWYER") {
      return new HttpError(
        "This email is registered to a lawyer account. Use a different email for your client account.",
        409,
        "EMAIL_REGISTERED_AS_LAWYER",
      );
    }
    return new HttpError(duplicateEmailMessage(existing, "Email already in use", requestTenantCode), 409);
  }

  /** Flips a freshly verified PENDING account straight to ACTIVE when it's a client-app (USER)
   * account — admin approval is only for lawyers — when its Tenant has auto-approve on (admin
   * Settings page), or when an organization has invited it — the inviting owner/admin vouches
   * for them. This is also where an invite sent to the address before it had
   * an account becomes the user's own (OrganizationEmailInviteRepo.claim), whatever the account's
   * approval status. Called at the moment the email becomes verified —
   * verifyOtp for password signups, account creation for Google ones — never at row creation
   * for password signups: AuthRepo.deleteUnverifiedPendingUser (cancelSignup) only matches
   * unverified PENDING rows, so an unverified ACTIVE row could never be cleaned up.
   * No session wipe or email, unlike AdminSvc.transition — the user is signing in right now
   * and the session about to be issued already sees ACTIVE. Also called by AdminSvc.verifyEmail,
   * where an admin marks the email verified in place of the OTP. Returns whether it approved.
   * A platform admin's invite to the address on the account's site (LawyerInviteSvc.claim) is
   * claimed here too, before the approval, and approves the account the same way. */
  static async autoApproveIfEnabled(user: { id: string; email: string; role: Role; tenantId: string | null; approvalStatus: string }) {
    const invited = await OrganizationEmailInviteRepo.claim(user.id, user.email);
    const lawyerInvite = await LawyerInviteSvc.claim(user);
    if (user.approvalStatus !== "PENDING") return false;
    if (user.role !== "USER" && !invited && !lawyerInvite && !(await TenantSettingSvc.isAutoApproveOn(user.tenantId))) return false;
    await AuthRepo.setApprovalStatus(user.id, "ACTIVE", null);
    return true;
  }

  /** "Use a different email" on the sign-up OTP screen — lets an abandoned signup attempt be
   * cleaned up so the same email can be reused immediately, instead of permanently colliding
   * with (and, before this endpoint existed, occasionally 500ing) a later signup attempt. Same
   * anti-enumeration shape as sendOtp/forgotPassword below: always the same response regardless
   * of whether anything was actually deleted, so this can't be used to probe registered emails.
   * AuthRepo.deleteUnverifiedPendingUser is scoped so a verified or admin-approved/denied
   * account is never touched, no matter what email is passed in. */
  static async cancelSignup(email: string): Promise<{ message: string }> {
    const { count } = await AuthRepo.deleteUnverifiedPendingUser(email);
    if (count > 0) {
      await SecurityAuditSvc.record({
        action: "auth.signup_cancelled",
        actorId: null,
        organizationId: null,
        payload: { email: normalizeEmail(email) },
      });
    }
    return { message: "If a pending signup exists for this email, it has been cancelled" };
  }

  /** A user's account is exclusive to whichever Tenant their organization was created
   * under — signing in from the other Tenant's domain with the same account must be
   * rejected outright, not silently redirected post-login (see app/(protected)/layout.tsx on
   * the frontend for the older, looser redirect-based behavior this replaces at the trust
   * boundary). A user with no organization yet (verified but never finished onboarding) or an
   * unresolved request origin (non-subdomain host, e.g. local tooling) has nothing to conflict
   * with, so both are let through. 409, not 403 — unified-auth.tsx's sign-in handler already
   * treats a 403 from login() as "email not verified" and redirects to the OTP screen, which
   * would be wrong here (the email *is* verified) and would loop back into a verify-otp 400. */
  private static async assertTenantAccess(userId: string, requestTenantCode: TenantCode | null) {
    if (!requestTenantCode) return;
    // The organization's site, or a solo lawyer's own (they have no organization).
    const site = await AuthRepo.findSiteCode(userId);
    if (!site || site === requestTenantCode) return;
    // The client app shows a "this account is on the Korea site" screen with a button to that
    // site, so it gets a code and where to go. The lawyer app keeps its message.
    if (currentClientApp() === "user") {
      const name = isTenantCode(site) ? CLIENT_SITE_NAMES[site] : site;
      throw new HttpError(`This account is on the ilovelawyer ${name} site. Sign in there instead.`, 409, "WRONG_SITE", {
        site,
        siteUrl: clientOriginForSite(site),
      });
    }
    throw new HttpError(`This account belongs to the ${site} tenant and cannot sign in from ${requestTenantCode}.`, 409);
  }

  /** An account signs in only to its own app: LAWYER to ilovelawyer-app, USER to the client app
   * (utils/client-app.ts). ADMIN is exempt — ilovelawyer-admin sends no X-Client-App header and
   * has its own role check. Called by every path that issues a session (refresh has its own
   * quieter version). 409 with code WRONG_APP, not 403, for the same reason as assertTenantAccess
   * above: the app's sign-in handler reads a 403 as "email not verified". */
  /** The native app's account check, in place of assertTenantAccess: only a client account, and
   * only on the market the app chose (an account with no site is on the default one). */
  private static async assertNativeClient(user: { id: string; role: Role }, nativeTenant: TenantCode) {
    if (user.role !== "USER") throw new HttpError("A client account is required", 409, "WRONG_APP");
    const accountTenant = (await AuthRepo.findSiteCode(user.id)) ?? DEFAULT_CLIENT_TENANT_CODE;
    if (accountTenant !== nativeTenant) throw new HttpError("Sign in to the tenant for this account", 409, "WRONG_SITE");
  }

  private static assertClientApp(user: { role: Role }) {
    if (user.role === "ADMIN" || user.role === roleForClientApp(currentClientApp())) return;
    const message =
      user.role === "LAWYER"
        ? "This is a lawyer account. Sign in from the ilovelawyer lawyer app."
        : "This is a client account. Sign in from the ilovelawyer client app.";
    throw new HttpError(message, 409, "WRONG_APP");
  }

  /** Every path below that issues a session calls this once its checks have passed (refresh
   * never does): a completed sign-in during the deletion grace period restores the account —
   * see AccountDeletionSvc.restoreOnSignIn. Touches the DB only when the row the caller already
   * read shows a scheduled deletion. */
  private static async restoreIfScheduled(
    user: { id: string; email: string; name: string | null; role?: string; deletionRequestedAt?: Date | null } | null,
  ): Promise<boolean> {
    if (!user?.deletionRequestedAt) return false;
    return AccountDeletionSvc.restoreOnSignIn(user);
  }

  /** Redeems an optional case-lawyer invite token at the moment an account becomes logged in and
   * verified (verifyOtp, the signup branch of loginWithGoogle, login, and the Google sign-in
   * branch). `null` when no token was given at all, so the caller can tell "no token" apart from
   * "token given but it didn't work" in the response. CaseLawyerInviteSvc.redeem only returns an
   * error object (never throws) for its own enumerated outcomes — it can still throw a genuine
   * exception for anything else (a DB failure, something unexpected inside its transaction), and
   * that must never block or fail the surrounding auth flow. A thrown exception is logged (so
   * it's not silently swallowed) and reported back as the generic "nothing to attach" outcome. */
  private static async redeemCaseInvite(
    user: { id: string; email: string },
    caseInviteToken: string | undefined,
  ): Promise<RedeemResult | null> {
    if (!caseInviteToken) return null;
    try {
      return await CaseLawyerInviteSvc.redeem(user, caseInviteToken);
    } catch (err) {
      logger.error("AuthSvc: case-lawyer invite redemption threw", { err, userId: user.id });
      return { error: "INVITE_NOT_FOUND" };
    }
  }

  /** Runs one sign-in path and writes its auth.login security audit row: SUCCESS naming the
   * signed-in user, or FAILURE with the refusal's reason and the email that was tried (so a firm
   * sees failed attempts against its members). `method` says which path it was. */
  private static async auditSignIn<T>(
    method: string,
    attemptedEmail: string | undefined,
    run: () => Promise<T>,
    signedInUserId: (result: T) => string | null | undefined,
  ): Promise<T> {
    const result = await AuthSvc.auditFailedSignIn(method, attemptedEmail, run);
    await SecurityAuditSvc.record({ action: "auth.login", actorId: signedInUserId(result) ?? null, payload: { method } });
    return result;
  }

  /** The FAILURE half of auditSignIn alone, for the native password steps: they check a password
   * or reset token like a sign-in does, but a success signs nobody in, so it writes no SUCCESS row. */
  private static async auditFailedSignIn<T>(method: string, attemptedEmail: string | undefined, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      await SecurityAuditSvc.recordFailure({ action: "auth.login", actorId: null, attemptedEmail, payload: { method } }, err);
      throw err;
    }
  }

  static async login(
    email: string,
    password: string,
    remember = false,
    requestTenantCode: TenantCode | null = null,
    caseInviteToken?: string,
    nativeTenant?: TenantCode,
  ) {
    return AuthSvc.auditSignIn(
      "password",
      email,
      () => AuthSvc.passwordLogin(email, password, remember, requestTenantCode, caseInviteToken, nativeTenant),
      (result) => result.user?.id,
    );
  }

  private static async passwordLogin(
    email: string,
    password: string,
    remember: boolean,
    requestTenantCode: TenantCode | null,
    caseInviteToken?: string,
    nativeTenant?: TenantCode,
  ) {
    const user = await AuthRepo.findByEmail(email);
    // A Google SSO account gets the same generic 401 as a wrong password, so this endpoint
    // can't be used to learn which emails are Google accounts. forgotPassword emails the
    // owner a "use Continue with Google" note instead of a reset link.
    if (!user || !user.password || isGoogleSsoAccount(user)) {
      throw new HttpError("Invalid email or password", 401);
    }

    const isValid = await bcrypt.compare(password, user.password);
    if (!isValid) {
      // Only for an account that exists; an unknown email has no actor to attribute it to, and
      // recording the typed address would store a stranger's personal data.
      await AuditSvc.record({ action: AuditAction.LoginFailed, actorId: user.id, payload: { reason: "wrong_password" } });
      throw new HttpError("Invalid email or password", 401);
    }

    if (!user.isEmailVerified) {
      throw new HttpError("Email not verified", 403, "EMAIL_NOT_VERIFIED");
    }

    // Legacy accounts created under the old, weaker password policy — one-time gate, cleared
    // by updateRequiredPassword below. 428 (Precondition Required), not 403, so it can't be
    // confused with the email-not-verified case above; unified-auth.tsx's sign-in handler
    // checks for this status specifically and routes to a "set a new password" step instead
    // of issuing a session. Never applied to ADMIN — those are bootstrap/seeded operator
    // accounts (see the migration's backfill), and ilovelawyer-admin has no self-service
    // recovery UI for this gate the way ilovelawyer-app does, so flagging one would lock
    // staff out with no way back in.
    if (user.mustChangePassword && user.role !== "ADMIN") {
      throw new HttpError("Password update required", 428);
    }

    if (nativeTenant) await AuthSvc.assertNativeClient(user, nativeTenant);
    AuthSvc.assertClientApp(user);
    if (!nativeTenant) await AuthSvc.assertTenantAccess(user.id, requestTenantCode);
    const deletionCancelled = await AuthSvc.restoreIfScheduled(user);
    const caseLawyerInvite = await AuthSvc.redeemCaseInvite(user, caseInviteToken);

    const { accessToken, refreshToken } = loginToken(user.id, remember, nativeTenant);

    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
    await AuthRepo.createSession(user.id, refreshToken, expiresAt);
    await AuthRepo.updateLastLogin(user.id);
    await AuditSvc.record({ action: AuditAction.LoginSucceeded, actorId: user.id, payload: { method: "password" } });

    return {
      user: await AuthRepo.findById(user.id),
      accessToken,
      refreshToken,
      deletionCancelled,
      caseLawyerInvite,
    };
  }

  /** Completes the one-time forced password update for a legacy (mustChangePassword) account.
   * Re-verifies currentPassword itself rather than trusting a session, since login() above
   * blocks before a session is ever issued for this account — the same knowledge-of-current-
   * password check login() already did is what authorizes this call. On success, behaves like
   * a completed login: clears the gate, creates a session, and returns tokens the same shape
   * as login()'s, so the frontend can proceed exactly as it would after a normal sign-in. */
  static async updateRequiredPassword(
    email: string,
    currentPassword: string,
    newPassword: string,
    remember = false,
    requestTenantCode: TenantCode | null = null,
  ) {
    return AuthSvc.auditSignIn(
      "password_update",
      email,
      () => AuthSvc.applyRequiredPasswordUpdate(email, currentPassword, newPassword, remember, requestTenantCode),
      (result) => result.user?.id,
    );
  }

  /** The native app's forced password update: the same checks, with the app's market checked by
   * assertNativeClient (as at /auth/native/login, so a password changed here can sign in there).
   * It signs nobody in: no session, no last-login, no sign-in audit, and a scheduled deletion
   * stays scheduled until the client signs in through /auth/native/login. */
  static async updateRequiredPasswordNative(email: string, currentPassword: string, newPassword: string, nativeTenant: TenantCode) {
    await AuthSvc.auditFailedSignIn("password_update", email, () =>
      AuthSvc.changeRequiredPassword(email, currentPassword, newPassword, (user) => AuthSvc.assertNativeClient(user, nativeTenant)),
    );
  }

  private static async applyRequiredPasswordUpdate(
    email: string,
    currentPassword: string,
    newPassword: string,
    remember: boolean,
    requestTenantCode: TenantCode | null,
  ) {
    const user = await AuthSvc.changeRequiredPassword(email, currentPassword, newPassword, (u) =>
      AuthSvc.assertTenantAccess(u.id, requestTenantCode),
    );
    const deletionCancelled = await AuthSvc.restoreIfScheduled(user);

    const { accessToken, refreshToken } = loginToken(user.id, remember);

    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
    await AuthRepo.createSession(user.id, refreshToken, expiresAt);
    await AuthRepo.updateLastLogin(user.id);
    await AuditSvc.record({ action: AuditAction.LoginSucceeded, actorId: user.id, payload: { method: "password_required_update" } });

    return {
      user: await AuthRepo.findById(user.id),
      accessToken,
      refreshToken,
      deletionCancelled,
    };
  }

  /** Checks the current password and replaces it, clearing the mustChangePassword gate. `assertSite`
   * is the caller's market check (web or native), run after the role check and before any change. */
  private static async changeRequiredPassword(
    email: string,
    currentPassword: string,
    newPassword: string,
    assertSite: (user: { id: string; role: Role }) => Promise<void>,
  ) {
    const user = await AuthRepo.findByEmail(email);
    if (!user || !user.password || isGoogleSsoAccount(user)) {
      throw new HttpError("Invalid email or password", 401);
    }

    const isValid = await bcrypt.compare(currentPassword, user.password);
    if (!isValid) {
      throw new HttpError("Invalid email or password", 401);
    }

    if (!user.mustChangePassword) {
      throw new HttpError("Password update was not required for this account", 409);
    }

    AuthSvc.assertClientApp(user);
    await assertSite(user);

    const hashedPassword = await bcrypt.hash(newPassword, BCRYPT_SALT_ROUNDS);
    await AuthRepo.updatePasswordAndClearMustChange(user.id, hashedPassword);
    await SecurityAuditSvc.record({ action: "auth.password_changed", actorId: user.id, payload: { reason: "required_update" } });
    await AuditSvc.record({ action: AuditAction.PasswordChanged, actorId: user.id, payload: { via: "required_update" } });
    return user;
  }

  static async sendOtp(email: string) {
    // Mirrors forgotPassword()'s anti-enumeration pattern below: always the
    // same response, regardless of whether the account exists or is already
    // verified, so this endpoint can't be used to probe registered emails.
    const result = { message: "If the email exists and needs verification, a code will be sent" };

    const user = await AuthRepo.findByEmail(email);
    if (!user || user.isEmailVerified) {
      return result;
    }

    if (user.emailVerificationLastSentAt) {
      const elapsedMs = Date.now() - user.emailVerificationLastSentAt.getTime();
      if (elapsedMs < EMAIL_VERIFICATION_RESEND_COOLDOWN_MS) {
        return result;
      }
    }

    const code = generateOtpCode();
    const expiresAt = new Date(Date.now() + EMAIL_VERIFICATION_EXPIRY_MS);
    await AuthRepo.setEmailVerificationCode(user.id, code, expiresAt);

    const html = await renderTemplate("verify-email", {
      name: user.name || "there",
      code,
    });
    await sendEmail({ to: user.email, subject: "Verify your email", html });

    return result;
  }

  /** `nativeTenant` is the Android/iOS app's market (/auth/native/verify-otp): the account must be a
   * client on that market, and the session is a native one bound to it, kept only when `remember`
   * — the same rules as a native password login. */
  static async verifyOtp(email: string, code: string, caseInviteToken?: string, nativeTenant?: TenantCode, remember = true) {
    return AuthSvc.auditSignIn(
      "email_verification",
      email,
      () => AuthSvc.verifyOtpAndSignIn(email, code, caseInviteToken, nativeTenant, remember),
      (result) => result.user?.id,
    );
  }

  private static async verifyOtpAndSignIn(
    email: string,
    code: string,
    caseInviteToken: string | undefined,
    nativeTenant: TenantCode | undefined,
    remember: boolean,
  ) {
    const user = await AuthRepo.findByEmail(email);
    if (!user) {
      throw new HttpError("Invalid or expired code", 400);
    }

    if (user.isEmailVerified) {
      throw new HttpError("Email already verified", 400);
    }

    if (!user.emailVerificationCode || !user.emailVerificationExpiry || user.emailVerificationExpiry < new Date()) {
      throw new HttpError("Invalid or expired code", 400);
    }

    if (user.emailVerificationAttempts >= EMAIL_VERIFICATION_MAX_ATTEMPTS) {
      await AuthRepo.invalidateEmailVerificationCode(user.id);
      throw new HttpError("Too many incorrect attempts. Request a new code.", 400);
    }

    if (user.emailVerificationCode !== code) {
      await AuthRepo.incrementEmailVerificationAttempts(user.id);
      throw new HttpError("Invalid or expired code", 400);
    }

    // Before the email is marked verified: a code typed into the wrong market's app verifies nothing.
    if (nativeTenant) await AuthSvc.assertNativeClient(user, nativeTenant);
    AuthSvc.assertClientApp(user);
    await AuthRepo.markEmailVerified(user.id);
    await SecurityAuditSvc.record({ action: "auth.email_verified", actorId: user.id });
    await AuthSvc.autoApproveIfEnabled(user);
    const caseLawyerInvite = await AuthSvc.redeemCaseInvite(user, caseInviteToken);
    await AuthRepo.updateLastLogin(user.id);

    // No "remember" preference exists at signup time — the web defaults to true, matching
    // loginWithGoogle's default for the same reason (a fresh account, not a
    // returning-user login). The native app sends its own.
    const { accessToken, refreshToken } = loginToken(user.id, remember, nativeTenant);
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
    await AuthRepo.createSession(user.id, refreshToken, expiresAt);
    await AuditSvc.record({ action: AuditAction.LoginSucceeded, actorId: user.id, payload: { method: "email_otp" } });

    return {
      user: await AuthRepo.findById(user.id),
      accessToken,
      refreshToken,
      caseLawyerInvite,
    };
  }

  /** Media requests validate the browser cookie without consuming its one-time refresh. */
  static currentBrowserSession(refreshToken: string, requestTenantCode: TenantCode | null = null) {
    return AuthSvc.validateSession(refreshToken, requestTenantCode);
  }

  private static async validateSession(refreshToken: string, requestTenantCode: TenantCode | null, nativeTenant?: TenantCode) {
    let payload: { userId: string; remember?: boolean; nativeTenant?: TenantCode };
    try {
      payload = jwt.verify(refreshToken, REFRESH_TOKEN_SECRET) as typeof payload;
    } catch {
      throw new HttpError("Invalid or expired refresh token", 401);
    }

    if (payload.nativeTenant !== nativeTenant) throw new HttpError("Invalid or expired refresh token", 401);
    const session = await AuthRepo.findByRefreshToken(refreshToken);
    if (!session || session.userId !== payload.userId || session.expiresAt <= new Date()) {
      throw new HttpError("Invalid or expired refresh token", 401);
    }

    // Without this, a refreshToken cookie left over on the "wrong" Tenant's subdomain
    // (e.g. from testing before this account's org existed, or before Tenants were
    // exclusive) would silently resume the session there — app/(auth)/layout.tsx's
    // redirect-if-authed check on /login redeems exactly this cookie, so a stale cross-
    // tenant session would auto-login and immediately bounce through the older
    // window.location redirect in app/(protected)/layout.tsx instead of ever showing the
    // sign-in form. Reusing the same 401/message as an actually-invalid token is deliberate:
    // every caller of refreshAccessToken() already treats any failure as "not logged in
    // here", so no frontend branching is needed — see assertTenantAccess above for why
    // login()/loginWithGoogle() use 409 instead. The token isn't deleted on this path (unlike
    // a normal rotation below) — it's still good for a refresh from its actual tenant.
    if (requestTenantCode) {
      const site = await AuthRepo.findSiteCode(payload.userId);
      if (nativeTenant ? (site ?? DEFAULT_CLIENT_TENANT_CODE) !== nativeTenant : site && site !== requestTenantCode) {
        throw new HttpError("Invalid or expired refresh token", 401);
      }
    }

    // Both apps call this API, so its refresh cookie is shared between them: without this, a
    // lawyer's session would quietly resume inside the client app (and the reverse). Same quiet
    // 401 as the cross-tenant case above, and the token is kept for a refresh from its own app.
    const owner = await AuthRepo.findById(payload.userId);
    if (nativeTenant && owner?.role !== "USER") throw new HttpError("Invalid or expired refresh token", 401);
    if (owner && owner.role !== "ADMIN" && owner.role !== roleForClientApp(currentClientApp())) {
      throw new HttpError("Invalid or expired refresh token", 401);
    }

    return payload;
  }

  /** Rotate by matching the previous token in the same database write. Only one parallel refresh wins. */
  static async refreshNative(refreshToken: string, tenant: TenantCode) {
    const payload = await AuthSvc.validateSession(refreshToken, tenant, tenant);
    const remember = !!payload.remember;
    const trial = await AuthRepo.findTrialState(payload.userId);
    const expiresAt = trial?.expiresAt ?? new Date(Date.now() + REFRESH_TOKEN_EXPIRY_DAYS * 86400000);
    const tokens = loginToken(payload.userId, remember, tenant);
    if (expiresAt <= new Date() || !(await AuthRepo.rotateNativeSession(refreshToken, tokens.refreshToken, expiresAt))) {
      throw new HttpError("Invalid or expired refresh token", 401);
    }
    return { ...tokens, remember, tenantCode: tenant, user: { id: payload.userId, role: "USER" } };
  }

  /** Ends the app's session, and with it this installation's push registration when the app names
   * it: a phone that signed out gets no more notifications for this account. */
  static async logoutNative(refreshToken: string, tenant: TenantCode, pushInstallationId?: string) {
    const payload = await AuthSvc.validateSession(refreshToken, tenant, tenant);
    if (pushInstallationId) await PushDeviceRepo.remove(pushInstallationId, payload.userId);
    await AuthSvc.logout(refreshToken);
  }

  static async refresh(refreshToken: string, requestTenantCode: TenantCode | null = null) {
    const payload = await AuthSvc.currentBrowserSession(refreshToken, requestTenantCode);
    await AuthRepo.deleteByRefreshToken(refreshToken);

    // A trial guest's session ends with the trial, and so does what a refresh can renew it to.
    const trial = await AuthRepo.findTrialState(payload.userId);
    if (trial && trial.expiresAt <= new Date()) throw new HttpError("Invalid or expired refresh token", 401);

    const remember = !!payload.remember;
    const { accessToken, refreshToken: newRefreshToken } = loginToken(payload.userId, remember);
    const expiresAt = trial?.expiresAt ?? new Date(Date.now() + REFRESH_TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
    await AuthRepo.createSession(payload.userId, newRefreshToken, expiresAt);

    return { accessToken, refreshToken: newRefreshToken, remember };
  }

  static async logout(refreshToken: string) {
    const session = await AuthRepo.findByRefreshToken(refreshToken);
    // The token is only decoded, not verified: an expired or forged one still ends the session
    // below, and the event just attributes it when the claim is present.
    const userId = (jwt.decode(refreshToken) as { userId?: string } | null)?.userId;
    await AuthRepo.deleteByRefreshToken(refreshToken);
    if (session) await SecurityAuditSvc.record({ action: "auth.logout", actorId: session.userId });
    if (userId) await AuditSvc.record({ action: AuditAction.LoggedOut, actorId: userId });
  }

  /** The 409 for a Google sign-in whose email already belongs to an account that isn't bound
   * to this Google identity. `code` tells the client what it can do next:
   * GOOGLE_LINK_REQUIRED → offer the password-confirmed link step (linkGoogle below);
   * GOOGLE_ACCOUNT_MISMATCH → the account is already bound to a *different* Google identity;
   * no code → nothing to offer here (the account lives on another Tenant's site, or is an
   * operator ADMIN account, which is never linked). */
  private static googleEmailConflict(
    existing: { email: string; role: string; googleId: string | null; tenant: { code: string; name: string } | null },
    requestTenantCode: TenantCode | null,
  ): HttpError {
    const message = duplicateEmailMessage(existing, "Email already registered with a different sign-in method", requestTenantCode);
    if (existing.googleId) {
      return new HttpError("This email is already connected to a different Google account", 409, "GOOGLE_ACCOUNT_MISMATCH");
    }
    if (existing.role === "ADMIN" || (existing.tenant && existing.tenant.code !== requestTenantCode)) {
      return new HttpError(message, 409);
    }
    // `email` lets the link step show which account it's about to connect to. Only ever sent
    // to a caller holding a valid Google token for this exact, Google-verified address, so it
    // reveals nothing they don't already know.
    return new HttpError(message, 409, "GOOGLE_LINK_REQUIRED", { email: existing.email });
  }

  /** `acceptedTerms` only matters when this call would create the account — a returning
   * Google user is never re-asked. Without it, nothing is created and the client gets 428
   * TERMS_ACCEPTANCE_REQUIRED so it can show the Terms and retry with the same token.
   * `confirmedAdult` is the same for a KR client's 18+ box: 428 AGE_CONFIRMATION_REQUIRED.
   * `nativeTenant` is the Android/iOS app's market (/auth/native/google): the token is then the
   * native SDK's ID token, the account must be a client on that market, and the session is a
   * native one bound to it — the same rules as a native password login. */
  static async loginWithGoogle(
    idToken: string,
    remember = true,
    requestTenantCode: TenantCode | null = null,
    acceptedTerms = false,
    caseInviteToken?: string,
    confirmedAdult = false,
    nativeTenant?: TenantCode,
  ) {
    return AuthSvc.auditSignIn(
      "google",
      undefined,
      () => AuthSvc.googleSignIn(idToken, remember, requestTenantCode, acceptedTerms, caseInviteToken, confirmedAdult, nativeTenant),
      (result) => result.user?.id,
    );
  }

  private static async googleSignIn(
    idToken: string,
    remember: boolean,
    requestTenantCode: TenantCode | null,
    acceptedTerms: boolean,
    caseInviteToken: string | undefined,
    confirmedAdult: boolean,
    nativeTenant?: TenantCode,
  ) {
    const { googleId, email: googleEmail, name, picture, isEmailVerified } = nativeTenant
      ? await verifyGoogleIdToken(idToken)
      : await verifyGoogleToken(idToken);

    if (!googleId) {
      throw new HttpError("Invalid Google token", 401);
    }

    if (!isEmailVerified) {
      throw new HttpError("Google account email is not verified", 401);
    }

    const email = normalizeEmail(googleEmail);
    let user = await AuthRepo.findByGoogleId(googleId);
    let created = false;
    let caseLawyerInvite: RedeemResult | null = null;

    if (!user) {
      const existingByEmail = await AuthRepo.findByEmail(email);
      // A password signup that never verified its email (and was never admin-reviewed) is the
      // same limbo row cancelSignup already lets anyone clear — it never proved ownership of
      // this inbox, while Google just did. Replaced below rather than blocking the real owner
      // (and so a squatted, unverified signup can't be used to pre-hijack their account).
      const replacesAbandonedSignup =
        !!existingByEmail && !existingByEmail.isEmailVerified && existingByEmail.approvalStatus === "PENDING";
      if (existingByEmail && !replacesAbandonedSignup) {
        throw AuthSvc.googleEmailConflict(existingByEmail, requestTenantCode);
      }

      if (!acceptedTerms) {
        // 428 matches login()'s "one more step before a session" meaning, but clients must
        // branch on `code` — on /login, a bare 428 means the forced password update instead.
        throw new HttpError("Terms acceptance required", 428, "TERMS_ACCEPTANCE_REQUIRED");
      }

      // Same Tenant rule as password signup — see the comment there.
      const role = roleForClientApp(currentClientApp());
      const tenantCode = AuthSvc.signupTenantCode(role, requestTenantCode);
      const ageConfirmationVersion = AuthSvc.ageConfirmationVersionFor(role, tenantCode, confirmedAdult);
      if (ageConfirmationVersion === undefined) {
        // Before the abandoned-signup delete below: a refusal changes nothing, and the retry with
        // the same token finds the same state.
        throw new HttpError("Please confirm you are 18 or older.", 428, "AGE_CONFIRMATION_REQUIRED");
      }

      if (replacesAbandonedSignup) {
        await AuthRepo.deleteUnverifiedPendingUser(email);
      }

      const tenantId = tenantCode ? await TenantRepo.findIdByCode(tenantCode) : null;
      try {
        user = await AuthRepo.createGoogleUser({
          email,
          googleId,
          name: name ?? undefined,
          role,
          tenantId,
          termsVersion: termsVersionFor(role, tenantCode),
          privacyNoticeVersion: publishedNoticeVersion(role, tenantCode),
        verifyBeforePlan: AuthSvc.verifiesBeforePlan(role, tenantCode),
          ageConfirmationVersion,
        });
        created = true;
      } catch (err) {
        // The findByGoogleId/findByEmail checks above aren't atomic with the insert — a
        // double click, two tabs or a retry can race another request for the same identity
        // past them. Resolve to whatever the winner created instead of a 500.
        user = await AuthSvc.resolveGoogleCreateRace(err, googleId, email, requestTenantCode);
      }
    }

    if (created) {
      await SecurityAuditSvc.record({ action: "auth.signup", actorId: user.id, payload: { method: "google" } });

      // Google has already verified the email, so this is the verification moment — the
      // counterpart of verifyOtp's call for password signups.
      await AuthSvc.autoApproveIfEnabled(user);
      caseLawyerInvite = await AuthSvc.redeemCaseInvite(user, caseInviteToken);

      // The Google profile photo becomes the default avatar — copied once, here, and never on a
      // returning login or a link. Waited on briefly so the response (and the new user's first
      // screen) already carries it; a slow copy finishes in the background. Never fails sign-in.
      const photoImport = AvatarSvc.importGooglePhoto(user.id, picture);
      await Promise.race([photoImport, new Promise((resolve) => setTimeout(resolve, GOOGLE_PHOTO_SIGNUP_WAIT_MS).unref())]);
    } else {
      if (nativeTenant) await AuthSvc.assertNativeClient(user, nativeTenant);
      AuthSvc.assertClientApp(user);
      if (!nativeTenant) await AuthSvc.assertTenantAccess(user.id, requestTenantCode);
      await AuthRepo.updateLastLogin(user.id);
      caseLawyerInvite = await AuthSvc.redeemCaseInvite(user, caseInviteToken);
    }

    // A just-created account never has a deletion scheduled, so this only ever acts on a
    // returning user.
    const deletionCancelled = await AuthSvc.restoreIfScheduled(user);

    const { accessToken, refreshToken } = loginToken(user.id, remember, nativeTenant);
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
    await AuthRepo.createSession(user.id, refreshToken, expiresAt);
    await AuditSvc.record({ action: AuditAction.LoginSucceeded, actorId: user.id, payload: { method: "google" } });

    return {
      user: await AuthRepo.findById(user.id),
      accessToken,
      refreshToken,
      deletionCancelled,
      // This request made the account (not a returning user, nor the loser of a creation race): the
      // client app takes a new account into its first-case onboarding.
      isNewAccount: created,
      caseLawyerInvite,
    };
  }

  /** Maps a failed createGoogleUser to the account a concurrent request created first. A
   * P2002 on `googleId` means this exact identity won the race — log into it. A P2002 on
   * `email` means some account took the address: the same identity (log in), or a different
   * one (the usual email conflict). Anything else is a real error and is rethrown. */
  private static async resolveGoogleCreateRace(
    err: unknown,
    googleId: string,
    email: string,
    requestTenantCode: TenantCode | null,
  ) {
    if (isUniqueViolation(err, "googleId")) {
      const winner = await AuthRepo.findByGoogleId(googleId);
      if (winner) return winner;
    }
    if (isUniqueViolation(err, "email")) {
      const winner = await AuthRepo.findByEmail(email);
      if (winner?.googleId === googleId) return winner;
      if (winner) throw AuthSvc.googleEmailConflict(winner, requestTenantCode);
    }
    throw err;
  }

  /** The GOOGLE_LINK_REQUIRED follow-up: attaches a verified Google identity to the existing
   * password account with the same email, but only once the caller proves they own that
   * account by its password. A verified email match alone isn't enough — a Google Workspace
   * domain can reassign an ex-employee's address to someone else, and linking must not skip
   * the gates login() enforces (verification, forced password update, Tenant). On success
   * behaves like a completed login(). `nativeTenant` as in loginWithGoogle. */
  static async linkGoogle(
    idToken: string,
    password: string,
    remember = false,
    requestTenantCode: TenantCode | null = null,
    nativeTenant?: TenantCode,
  ) {
    return AuthSvc.auditSignIn(
      "google_link",
      undefined,
      () => AuthSvc.linkGoogleAndSignIn(idToken, password, remember, requestTenantCode, nativeTenant),
      (result) => result.user?.id,
    );
  }

  private static async linkGoogleAndSignIn(
    idToken: string,
    password: string,
    remember: boolean,
    requestTenantCode: TenantCode | null,
    nativeTenant?: TenantCode,
  ) {
    const { googleId, email, isEmailVerified } = nativeTenant ? await verifyGoogleIdToken(idToken) : await verifyGoogleToken(idToken);

    if (!googleId) {
      throw new HttpError("Invalid Google token", 401);
    }

    if (!isEmailVerified) {
      throw new HttpError("Google account email is not verified", 401);
    }

    const user = await AuthRepo.findByEmail(email);
    if (!user || !user.password || isGoogleSsoAccount(user)) {
      throw new HttpError("Invalid email or password", 401);
    }

    const isValid = await bcrypt.compare(password, user.password);
    if (!isValid) {
      throw new HttpError("Invalid email or password", 401);
    }

    if (user.role === "ADMIN") {
      throw new HttpError("Google sign-in can't be connected to this account", 409);
    }

    if (user.googleId && user.googleId !== googleId) {
      throw new HttpError("This email is already connected to a different Google account", 409, "GOOGLE_ACCOUNT_MISMATCH");
    }

    if (!user.isEmailVerified) {
      throw new HttpError("Email not verified", 403, "EMAIL_NOT_VERIFIED");
    }

    // Same gate and status as login() — the client routes to its "set a new password" step.
    if (user.mustChangePassword) {
      throw new HttpError("Password update required", 428);
    }

    if (nativeTenant) await AuthSvc.assertNativeClient(user, nativeTenant);
    AuthSvc.assertClientApp(user);
    if (!nativeTenant) await AuthSvc.assertTenantAccess(user.id, requestTenantCode);

    // Idempotent for a retry of a link that already went through.
    if (user.googleId !== googleId) {
      const linked = await AuthRepo.linkGoogleId(user.id, googleId);
      if (!linked) {
        throw new HttpError("This Google account could not be connected to this account", 409, "GOOGLE_ACCOUNT_MISMATCH");
      }
      await SecurityAuditSvc.record({ action: "auth.google_linked", actorId: user.id });

      try {
        const html = await renderTemplate("google-connected", { name: user.name || "there" });
        await sendEmail({ to: user.email, subject: "Google sign-in was connected to your ilovelawyer account", html });
      } catch (err) {
        logger.error("Failed to send google-connected email", { err, userId: user.id });
      }
    }

    const deletionCancelled = await AuthSvc.restoreIfScheduled(user);

    const { accessToken, refreshToken } = loginToken(user.id, remember, nativeTenant);

    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
    await AuthRepo.createSession(user.id, refreshToken, expiresAt);
    await AuthRepo.updateLastLogin(user.id);
    await AuditSvc.record({ action: AuditAction.LoginSucceeded, actorId: user.id, payload: { method: "google_link" } });

    return {
      user: await AuthRepo.findById(user.id),
      accessToken,
      refreshToken,
      deletionCancelled,
    };
  }

  /** Fresh Google Calendar access token for the signed-in user (see GoogleCalendarSvc). */
  static async refreshGoogleToken(userId: string) {
    return { access_token: await GoogleCalendarSvc.getAccessToken(userId) };
  }

  /** `requestOrigin`: the allow-listed frontend the request came from (requestFrontendOrigin), so
   * the emailed link opens on the same site the user is using. */
  static async forgotPassword(email: string, requestOrigin: string | null = null) {
    const user = await AuthRepo.findByEmail(email);
    const result = { message: "If the email exists, a reset link will be sent" };
    await SecurityAuditSvc.record({ action: "auth.password_reset_requested", actorId: null, attemptedEmail: email });

    // The app the account belongs to: for a client account the client app, for a lawyer the site
    // they asked from if it belongs to their Tenant, otherwise their Tenant's own subdomain
    // (uk./ph.) — see emailLinkOriginForAccount. user.tenant is already on hand from
    // findByEmail's include, so no extra lookup needed.
    const origin = emailLinkOriginForAccount(user, requestOrigin);

    // Google SSO accounts never get a password (see isGoogleSsoAccount). Same response as
    // every other case, so it reveals nothing — only the inbox owner learns to use Google.
    if (user && isGoogleSsoAccount(user)) {
      const html = await renderTemplate("google-sign-in", { name: user.name || "there", loginLink: `${origin}/login` });
      await sendEmail({ to: user.email, subject: "Sign in to ilovelawyer with Google", html });
      return result;
    }

    if (user) {
      const token = crypto.randomUUID();
      const expiresAt = new Date(Date.now() + OTP_EXPIRY_MS);
      await AuthRepo.setResetToken(user.id, token, expiresAt);

      const resetLink = `${origin}/reset-password?token=${token}`;
      const html = await renderTemplate("reset-password", {
        name: user.name || "User",
        resetLink,
      });

      await sendEmail({
        to: user.email,
        subject: "Reset your password",
        html,
      });
    }

    return result;
  }

  /** The hash a sign-in code is kept as (B3): bound to the account, so a hash copied to another
   * row matches nothing. */
  static signInCodeHash(userId: string, code: string): string {
    return crypto.createHash("sha256").update(`${userId}:${code}`).digest("hex");
  }

  /**
   * The client app's "Email me a sign-in code instead" (B3, /auth/native/sign-in-code). The same
   * answer whatever the address, as forgotPassword gives, so it can't be used to learn who has an
   * account. Sends only to a verified client account on the app's market, at most once a minute;
   * a Google account gets the "use Continue with Google" note instead, as a reset does.
   */
  static async requestSignInCode(email: string, nativeTenant: TenantCode) {
    const result = { message: "If the email can sign in here, a code will be sent" };
    await SecurityAuditSvc.record({ action: "auth.sign_in_code_requested", actorId: null, attemptedEmail: email });
    const user = await AuthRepo.findByEmail(email);
    if (!user || !user.isEmailVerified) return result;
    try {
      await AuthSvc.assertNativeClient(user, nativeTenant);
    } catch {
      return result;
    }
    if (user.signInCodeSentAt && Date.now() - user.signInCodeSentAt.getTime() < SIGN_IN_CODE_RESEND_COOLDOWN_MS) return result;

    if (isGoogleSsoAccount(user)) {
      await AuthRepo.markSignInCodeSent(user.id);
      const html = await renderTemplate("google-sign-in", { name: user.name || "there", loginLink: `${emailLinkOriginForAccount(user, null)}/login` });
      await sendEmail({ to: user.email, subject: "Sign in to ilovelawyer with Google", html });
      return result;
    }

    const code = generateOtpCode();
    await AuthRepo.setSignInCode(user.id, AuthSvc.signInCodeHash(user.id, code), new Date(Date.now() + SIGN_IN_CODE_EXPIRY_MS));
    const html = await renderTemplate("sign-in-code", { name: user.name || "there", code });
    await sendEmail({ to: user.email, subject: "Your ilovelawyer sign-in code", html });
    return result;
  }

  /** The code from requestSignInCode's email: signs in to the app's market, like a native password
   * login, and spends the code. Every refusal is the same 400, whatever the reason, until the
   * fifth wrong code, which spends it too. */
  static async verifySignInCode(email: string, code: string, nativeTenant: TenantCode, remember: boolean) {
    return AuthSvc.auditSignIn("email_code", email, () => AuthSvc.signInWithCode(email, code, nativeTenant, remember), (result) => result.user?.id);
  }

  private static async signInWithCode(email: string, code: string, nativeTenant: TenantCode, remember: boolean) {
    const invalid = () => new HttpError("Invalid or expired code", 400, "SIGN_IN_CODE_INVALID");
    const user = await AuthRepo.findByEmail(email);
    if (!user?.signInCodeHash || !user.signInCodeExpiry || user.signInCodeExpiry <= new Date()) throw invalid();
    if (user.signInCodeAttempts >= SIGN_IN_CODE_MAX_ATTEMPTS) {
      await AuthRepo.clearSignInCode(user.id);
      throw new HttpError("Too many incorrect attempts. Request a new code.", 400, "SIGN_IN_CODE_LOCKED");
    }
    const expected = Buffer.from(user.signInCodeHash, "hex");
    const given = Buffer.from(AuthSvc.signInCodeHash(user.id, code), "hex");
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
      await AuthRepo.incrementSignInCodeAttempts(user.id);
      throw invalid();
    }
    await AuthRepo.clearSignInCode(user.id);

    await AuthSvc.assertNativeClient(user, nativeTenant);
    const deletionCancelled = await AuthSvc.restoreIfScheduled(user);
    const { accessToken, refreshToken } = loginToken(user.id, remember, nativeTenant);
    await AuthRepo.createSession(user.id, refreshToken, new Date(Date.now() + REFRESH_TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000));
    await AuthRepo.updateLastLogin(user.id);
    await AuditSvc.record({ action: AuditAction.LoginSucceeded, actorId: user.id, payload: { method: "email_code" } });
    return { user: await AuthRepo.findById(user.id), accessToken, refreshToken, deletionCancelled };
  }

  static async validateResetToken(token: string): Promise<boolean> {
    return AuthRepo.isResetTokenValid(token);
  }

  static async resetPassword(token: string, password: string, remember = true) {
    return AuthSvc.auditSignIn(
      "password_reset",
      undefined,
      () => AuthSvc.resetPasswordAndSignIn(token, password, remember),
      (result) => result.userId,
    );
  }

  /** The native app's password reset: the same token and checks, plus the app's market
   * (assertNativeClient, as at /auth/native/login), all before the token is spent. It signs nobody
   * in: no session, no sign-in audit, and a scheduled deletion stays scheduled until the client
   * signs in through /auth/native/login. */
  static async resetPasswordNative(token: string, password: string, nativeTenant: TenantCode) {
    await AuthSvc.auditFailedSignIn("password_reset", undefined, () =>
      AuthSvc.spendResetToken(token, password, (owner) => AuthSvc.assertNativeClient(owner, nativeTenant)),
    );
  }

  private static async resetPasswordAndSignIn(token: string, password: string, remember: boolean) {
    const userId = await AuthSvc.spendResetToken(token, password, async () => {});
    // Resetting the password signs the user in (below), so it restores a scheduled account too.
    const resetUser = await AuthRepo.findById(userId);
    const deletionCancelled = await AuthSvc.restoreIfScheduled(resetUser);

    const { accessToken, refreshToken } = loginToken(userId, remember);
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
    await AuthRepo.createSession(userId, refreshToken, expiresAt);
    await AuditSvc.record({ action: AuditAction.LoginSucceeded, actorId: userId, payload: { method: "password_reset" } });

    return { accessToken, refreshToken, deletionCancelled, userId };
  }

  /** Sets the new password from a reset token and ends every session. `assertSite` is the native
   * market check (a no-op on the web). */
  private static async spendResetToken(
    token: string,
    password: string,
    assertSite: (owner: { id: string; role: Role }) => Promise<void>,
  ): Promise<string> {
    // Refused before the token is spent: a reset opened in the other app must leave the password,
    // the token and every session untouched, so the same link still works from the right app.
    const owner = await AuthRepo.findUserByResetToken(token);
    if (!owner) {
      throw new HttpError("Invalid or expired reset token", 400);
    }
    AuthSvc.assertClientApp(owner);
    await assertSite(owner);

    const hashedPassword = await bcrypt.hash(password, BCRYPT_SALT_ROUNDS);
    const userId = await AuthRepo.consumeResetToken(token, hashedPassword);
    if (!userId) {
      throw new HttpError("Invalid or expired reset token", 400);
    }

    await AuthRepo.deleteSessionsByUserId(userId);
    await SecurityAuditSvc.record({ action: "auth.password_reset", actorId: userId });
    await AuditSvc.record({ action: AuditAction.PasswordChanged, actorId: userId, payload: { via: "reset_link" } });
    return userId;
  }

  /** Consumes the one-time login link sent in the account approval email (AdminSvc.transition) or
   * the lawyer application approval email (LawyerVerificationSvc.verify) and mints a brand-new
   * session — the counterpart to resetPassword above, which does the same consume-token-then-login
   * shape for the password-reset flow. */
  static async consumeLoginLink(token: string, remember = true) {
    return AuthSvc.auditSignIn(
      "login_link",
      undefined,
      () => AuthSvc.consumeLoginLinkAndSignIn(token, remember),
      (result) => result.user?.id,
    );
  }

  private static async consumeLoginLinkAndSignIn(token: string, remember: boolean) {
    const userId = await AuthRepo.consumeLoginLinkToken(token);
    if (!userId) {
      throw new HttpError("Invalid or expired login link", 400);
    }

    // Defense in depth: approval already revoked sessions, but this clears anything created
    // since (e.g. a normal login the user did in the meantime).
    await AuthRepo.deleteSessionsByUserId(userId);
    const linkUser = await AuthRepo.findById(userId);
    if (linkUser) AuthSvc.assertClientApp(linkUser);
    const deletionCancelled = await AuthSvc.restoreIfScheduled(linkUser);

    const { accessToken, refreshToken } = loginToken(userId, remember);
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
    await AuthRepo.createSession(userId, refreshToken, expiresAt);
    await AuthRepo.updateLastLogin(userId);
    await AuditSvc.record({ action: AuditAction.LoginSucceeded, actorId: userId, payload: { method: "login_link" } });

    return {
      user: await AuthRepo.findById(userId),
      accessToken,
      refreshToken,
      deletionCancelled,
    };
  }
}

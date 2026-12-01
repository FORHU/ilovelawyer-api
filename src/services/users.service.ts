import bcrypt from "bcrypt";
import prisma from "../lib/prisma";
import { publishedNoticeVersion, termsVersionFor } from "../constants/auth.constants";
import { isTenantCode } from "../types/tenant-code";
import AuthRepo from "../repositories/auth.repository";
import SecurityAuditSvc from "./security-audit.service";
import HttpError from "../utils/http-error";
import { sendEmail } from "../utils/mailer";
import { renderTemplate } from "../utils/template";
import logger from "../utils/logger";
import { isGoogleSsoAccount } from "../utils/auth.utils";
import { ACCOUNT_DELETION_GRACE_PERIOD_DAYS, accountDeletionDueAt } from "../constants/account-deletion.constants";
import { BCRYPT_SALT_ROUNDS } from "../constants";
import AuditSvc, { AuditAction } from "./audit.service";
import PlanGateSvc from "./plan-gate.service";
import LawyerAddendumSvc from "./lawyer-addendum.service";
import DeletionBlockSvc from "./deletion-block.service";

function formatDate(date: Date): string {
  return date.toLocaleDateString("en-US", { dateStyle: "long" });
}

export function lawyerTermsReview(user: {
  role: string; tenant?: { code: string } | null; trialExpiresAt: Date | null;
  termsAcceptedAt: Date | null; termsVersion: string | null;
}) {
  const site = user.tenant?.code;
  if (user.role !== "LAWYER" || user.trialExpiresAt || (site !== "UK" && site !== "PH")) return null;
  const version = termsVersionFor("LAWYER", site);
  return { site, version, required: !user.termsAcceptedAt || user.termsVersion !== version };
}

export default class UsersSvc {
  /** The account, plus its verify before plan gate (PlanGateSvc), so the lawyer app routes a held
   * lawyer without a second request. Only here and on the endpoints built on it (setup complete,
   * solo): the other /me-shaped responses can't change the gate, and the app keeps what it had. */
  static async getMe(userId: string) {
    const user = await AuthRepo.findById(userId);
    if (!user) throw new HttpError("User not found", 404);
    const current = publishedNoticeVersion(user.role, isTenantCode(user.tenant?.code) ? user.tenant.code : null);
    const [planGate, lawyerAddendum] = await Promise.all([PlanGateSvc.stateOf(userId), LawyerAddendumSvc.status(userId)]);
    return { ...user, lawyerTerms: lawyerTermsReview(user), privacyNoticeCurrentVersion: current, privacyNoticeNeedsReview: !!current && current !== user.privacyNoticeVersion, planGate, lawyerAddendum };
  }

  static async acceptLawyerTerms(userId: string, site: unknown, version: unknown) {
    const user = await AuthRepo.findById(userId);
    if (!user) throw new HttpError("User not found", 404);
    const review = lawyerTermsReview(user);
    if (!review || site !== review.site || version !== review.version) {
      throw new HttpError("The displayed Terms have changed. Review the current Terms.", 409, "TERMS_VERSION_CHANGED");
    }
    if (review.required) {
      // Only stamp the first acceptance of this version, including concurrent retries.
      await prisma.user.updateMany({
        where: { id: userId, role: "LAWYER", tenant: { code: review.site }, termsVersion: user.termsVersion, termsAcceptedAt: user.termsAcceptedAt },
        data: { termsVersion: review.version, termsAcceptedAt: new Date() },
      });
    }
    const updated = await AuthRepo.findById(userId);
    const result = updated && lawyerTermsReview(updated);
    if (!result || result.required || result.site !== site || result.version !== version)
      throw new HttpError("Please review the current Terms.", 409, "TERMS_VERSION_CHANGED");
    return result;
  }

  static async dismissPrivacyNotice(userId: string, displayedVersion: unknown) {
    const user = await AuthRepo.findById(userId);
    if (!user) throw new HttpError("User not found", 404);
    const site = user.tenant?.code;
    const version = publishedNoticeVersion(user.role, isTenantCode(site) ? site : null);
    const changed = () => new HttpError("Refresh to see the current privacy notice.", 409, "PRIVACY_NOTICE_VERSION_CHANGED");
    if (!site || !version || displayedVersion !== version) throw changed();
    if (version !== user.privacyNoticeVersion) {
      await prisma.user.updateMany({
        where: { id: userId, role: user.role, tenant: { code: site }, privacyNoticeVersion: user.privacyNoticeVersion },
        data: { privacyNoticeVersion: version, privacyNoticeShownAt: new Date() },
      });
    }
    const updated = await AuthRepo.findById(userId);
    if (!updated || updated.role !== user.role || updated.tenant?.code !== site || updated.privacyNoticeVersion !== version) throw changed();
    return { privacyNoticeVersion: version, privacyNoticeCurrentVersion: version, privacyNoticeShownAt: updated.privacyNoticeShownAt, privacyNoticeNeedsReview: false };
  }

  static async updateMe(userId: string, data: { name?: string; username?: string }) {
    if (data.username) {
      const existing = await AuthRepo.findByUsername(data.username);
      if (existing && existing.id !== userId) {
        throw new HttpError("That username is taken. Try another one.", 409, "USERNAME_TAKEN");
      }
    }

    const updated = await AuthRepo.updateProfile(userId, data);
    await SecurityAuditSvc.record({
      action: "account.profile_updated",
      actorId: userId,
      targetType: "user",
      targetId: userId,
      payload: { fields: Object.keys(data).filter((key) => data[key as keyof typeof data] !== undefined) },
    });
    return updated;
  }

  /** Requires the current password (unlike the emailed forgot-password/reset-password flow)
   * since the user is already authenticated here — this is a self-service change, not a
   * recovery from being locked out. Google SSO accounts have no password to change. */
  static async changePassword(userId: string, currentPassword: string, newPassword: string) {
    const user = await AuthRepo.findByIdWithPasswordHash(userId);
    if (!user) throw new HttpError("User not found", 404);
    if (!user.password || isGoogleSsoAccount(user)) throw new HttpError("This account signed in with Google and has no password to change", 400);

    const isValid = await bcrypt.compare(currentPassword, user.password);
    if (!isValid) {
      const err = new HttpError("Current password is incorrect", 400);
      await SecurityAuditSvc.recordFailure({ action: "auth.password_changed", actorId: userId }, err);
      throw err;
    }

    const hashedPassword = await bcrypt.hash(newPassword, BCRYPT_SALT_ROUNDS);
    // changePasswordSchema enforces the current strong-password policy, so this also
    // satisfies mustChangePassword — a legacy user who reaches this endpoint with an
    // active session (e.g. one already open before the flag was ever checked) shouldn't
    // still be walled off by it on their next login.
    await AuthRepo.updatePasswordAndClearMustChange(userId, hashedPassword);
    await SecurityAuditSvc.record({ action: "auth.password_changed", actorId: userId, payload: { reason: "self_service" } });
    await AuditSvc.record({ action: AuditAction.PasswordChanged, actorId: userId });
  }

  /** Starts the grace period rather than deleting immediately — see
   * ACCOUNT_DELETION_GRACE_PERIOD_DAYS and AccountDeletionQueue, which performs the eventual
   * hard delete. Every session is revoked: signing back in is how a user keeps their account
   * (AccountDeletionSvc.restoreOnSignIn), so a session left open would sidestep that. The
   * controller clears this request's refresh cookie too.
   *
   * A password account must re-enter its password, same as changePassword — an open session
   * alone isn't enough to schedule a deletion. Google SSO accounts have no password to check. A
   * wrong password is a 400, not a 401, so the client doesn't treat it as an expired session.
   *
   * A client account (USER) with an open or engaged lawyer request is refused first, 409
   * OPEN_LAWYER_REQUESTS (DeletionBlockSvc): they withdraw or end it, then delete. Lawyer accounts
   * aren't checked. */
  static async requestDeletion(userId: string, password: string | undefined) {
    const user = await AuthRepo.findById(userId);
    if (!user) throw new HttpError("User not found", 404);
    if (user.deletionRequestedAt) throw new HttpError("Account deletion is already scheduled", 409);
    if (user.role === "USER") await DeletionBlockSvc.assertNoneOpen(userId);

    const credentials = await AuthRepo.findByIdWithPasswordHash(userId);
    if (credentials?.password && !isGoogleSsoAccount(credentials)) {
      if (!password) throw new HttpError("Password is required to delete your account", 400);
      const isValid = await bcrypt.compare(password, credentials.password);
      if (!isValid) throw new HttpError("Password is incorrect", 400);
    }

    const updated = await AuthRepo.setDeletionRequested(userId, new Date());
    await AuthRepo.deleteSessionsByUserId(userId);
    const scheduledFor = accountDeletionDueAt(updated.deletionRequestedAt!);
    await SecurityAuditSvc.record({
      action: "account.deletion_requested",
      actorId: userId,
      targetType: "user",
      targetId: userId,
      payload: { scheduledFor: scheduledFor.toISOString() },
    });
    await AuditSvc.record({
      action: AuditAction.AccountDeletionRequested,
      actorId: userId,
      payload: { scheduledFor: scheduledFor.toISOString() },
    });

    const html = await renderTemplate("account-deletion-scheduled", {
      name: updated.name || "there",
      scheduledFor: formatDate(scheduledFor),
      gracePeriodDays: String(ACCOUNT_DELETION_GRACE_PERIOD_DAYS),
    });
    await sendEmail({ to: updated.email, subject: "Your ilovelawyer account is scheduled for deletion", html }).catch((err) =>
      logger.error("Failed to send account-deletion-scheduled email", { err, userId }),
    );

    return updated;
  }

  /** Same check requestDeletion makes: a password account must re-enter its password before
   * something this sensitive, so an open session alone isn't enough. Google SSO accounts have no
   * password to check. A wrong password is a 400, not a 401, so the client doesn't treat it as an
   * expired session. */
  static async confirmPassword(userId: string, password: string | undefined) {
    const credentials = await AuthRepo.findByIdWithPasswordHash(userId);
    if (!credentials) throw new HttpError("User not found", 404);
    if (!credentials.password || isGoogleSsoAccount(credentials)) return;
    if (!password) throw new HttpError("Password is required to export your data", 400);
    if (!(await bcrypt.compare(password, credentials.password))) throw new HttpError("Password is incorrect", 400);
  }

  /** Undoes requestDeletion — only valid while the grace period is still running (the row still
   * exists to call this on otherwise). Signing in does the same (restoreOnSignIn); this endpoint
   * remains for a tab whose access token outlived the revoked sessions. */
  static async cancelDeletion(userId: string) {
    const user = await AuthRepo.findById(userId);
    if (!user) throw new HttpError("User not found", 404);
    if (!user.deletionRequestedAt) throw new HttpError("Account deletion is not scheduled", 409);

    const updated = await AuthRepo.setDeletionRequested(userId, null);
    await SecurityAuditSvc.record({ action: "account.deletion_cancelled", actorId: userId, targetType: "user", targetId: userId });
    await AuditSvc.record({ action: AuditAction.AccountDeletionCancelled, actorId: userId });

    const html = await renderTemplate("account-deletion-cancelled", { name: updated.name || "there" });
    await sendEmail({ to: updated.email, subject: "Your ilovelawyer account deletion has been cancelled", html }).catch((err) =>
      logger.error("Failed to send account-deletion-cancelled email", { err, userId }),
    );

    return updated;
  }
}

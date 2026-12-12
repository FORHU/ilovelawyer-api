import crypto from "crypto";
import type { LawyerInviteStatus, Role } from "@prisma/client";
import prisma from "../lib/prisma";
import LawyerInviteRepo, { type AdminLawyerInviteRow } from "../repositories/lawyer-invite.repository";
import AuthRepo from "../repositories/auth.repository";
import LawyerProfileRepo from "../repositories/lawyer-profile.repository";
import OrganizationEmailInviteRepo from "../repositories/organization-email-invite.repository";
import TenantRepo from "../repositories/tenant.repository";
import SecurityAuditSvc from "./security-audit.service";
import PlanGateSvc from "./plan-gate.service";
import { formatDateTime } from "./plan-trial.service";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";
import { sendEmail } from "../utils/mailer";
import { renderTemplate } from "../utils/template";
import { normalizeEmail } from "../utils/auth.utils";
import { emailLinkOrigin, emailLinkOriginForAccount } from "../utils/tenant-host";
import { DAY_MS } from "../constants/plan-trial.constants";
import {
  LAWYER_INVITE_EXPIRY_DAYS,
  LAWYER_INVITE_REMINDER_HOURS,
  LAWYER_INVITE_TRIAL_DAYS,
  type LawyerInviteViewStatus,
} from "../constants/lawyer-invite.constants";
import Joi from "joi";
import type { LawyerCountry } from "../constants/lawyer-application.constants";

/** The lawyer app's sign-up page reads this query parameter to prefill and lock the email. */
export const LAWYER_INVITE_SIGNUP_PARAM = "lawyerInvite";

/** Where the trial-started email sends the lawyer: the lawyer app's home. */
const APP_HOME_PATH = "/homepage";

/** What the sign-up page's lookup says about a link: nothing but what it needs for its banner. */
export interface LawyerInviteLookupDto {
  status: "valid" | "expired" | "revoked" | "accepted";
  email: string;
  site: string;
  siteName: string;
  trialDays: number;
}

const LOOKUP_STATUS: Record<LawyerInviteViewStatus, LawyerInviteLookupDto["status"]> = {
  PENDING: "valid",
  EXPIRED: "expired",
  REVOKED: "revoked",
  ACCEPTED: "accepted",
};

const hashToken = (token: string) => crypto.createHash("sha256").update(token).digest("hex");
const newToken = () => crypto.randomBytes(32).toString("base64url");
const expiryFrom = (now: Date) => new Date(now.getTime() + LAWYER_INVITE_EXPIRY_DAYS * DAY_MS);
/** The reminder's lead time, in ms. */
const REMINDER_LEAD_MS = LAWYER_INVITE_REMINDER_HOURS * 60 * 60 * 1000;
/** Most reminders one sweep sends; the next run picks up the rest. */
const REMINDER_BATCH = 200;

function viewStatus(invite: { status: LawyerInviteStatus; expiresAt: Date }, now: Date): LawyerInviteViewStatus {
  return invite.status === "PENDING" && invite.expiresAt <= now ? "EXPIRED" : invite.status;
}

/** The AdminLawyerInvite schema in swagger.ts: the invite and, once accepted, how far the lawyer
 * has got. Never the token. */
export function toAdminLawyerInvite(i: AdminLawyerInviteRow, now: Date = new Date()) {
  return {
    id: i.id,
    email: i.email,
    site: i.tenant.code,
    trialDays: i.trialDays,
    status: viewStatus(i, now),
    expiresAt: i.expiresAt,
    lastSentAt: i.lastSentAt,
    createdAt: i.createdAt,
    revokedAt: i.revokedAt,
    // When the lawyer was reminded the link expires soon; null until then, and again after a resend.
    reminderSentAt: i.reminderSentAt,
    // A pending link within LAWYER_INVITE_REMINDER_HOURS of expiring: worth a resend if nothing happens.
    expiringSoon: viewStatus(i, now) === "PENDING" && i.expiresAt.getTime() - now.getTime() <= REMINDER_LEAD_MS,
    note: i.note,
    invitedBy: i.invitedBy ? { id: i.invitedBy.id, name: i.invitedBy.name || i.invitedBy.email } : null,
    lawyer: i.acceptedBy
      ? {
          userId: i.acceptedBy.id,
          name: i.acceptedBy.name,
          signedUpAt: i.acceptedAt,
          applicationSubmittedAt: i.acceptedBy.clientRequestProfile?.submittedAt ?? null,
          verificationStatus: i.acceptedBy.clientRequestProfile?.verificationStatus ?? null,
          trialEndsAt: i.acceptedBy.planTrialEndsAt,
        }
      : null,
  };
}

/** The same check the single invite's validation makes on its address. */
const EMAIL = Joi.string().email().max(254).required();

/** One address of a bulk invite: invited (with the invite, emailSent included), or why not. */
export type BulkInviteResult =
  | { email: string; status: "invited"; invite: ReturnType<typeof toAdminLawyerInvite> & { emailSent: boolean } }
  | { email: string; status: "failed"; code: string; message: string };

/**
 * A platform admin's invitation to a lawyer (docs/adr/0023). The admin vouches for them, so the
 * invite stands in for both reviews: the account is approved when its email is verified on the
 * invite's site (claim), and its first Lawyer Application is verified on submission
 * (completeApplication, from LawyerProfileSvc.update). The lawyer still works solo and still fills
 * in the whole application: until it's in, the plan gate holds them (verifyBeforePlan, on every
 * site). Their free trial, of the length the admin chose, starts at that verification and then
 * runs like any solo lawyer's (PlanTrialSvc, AccountLimitsSvc). The invite is claimed by the
 * verified email, not the link's token: the token only lets the sign-up page show the invite.
 */
export default class LawyerInviteSvc {
  /** POST /api/admin/lawyer-invites. Refused for an address that already has an account (it goes
   * through the normal review) or that a firm has invited (its claim would make them a member). */
  static async create(
    input: { email: string; site: LawyerCountry; trialDays?: number; note?: string },
    adminId: string,
    now: Date = new Date(),
  ) {
    const email = normalizeEmail(input.email);
    const tenantId = await TenantRepo.findIdByCode(input.site);
    if (!tenantId) throw new HttpError(`Unknown site ${input.site}`, 404);
    await LawyerInviteSvc.assertInvitable(email);

    const token = newToken();
    const trialDays = input.trialDays ?? LAWYER_INVITE_TRIAL_DAYS;
    const invite = await LawyerInviteRepo.create(
      { email, tenantId, tokenHash: hashToken(token), trialDays, expiresAt: expiryFrom(now), invitedById: adminId, note: input.note?.trim() || null },
      now,
    );
    await SecurityAuditSvc.record({
      action: "admin.lawyer_invite.created",
      actorId: adminId,
      targetType: "lawyer_invite",
      targetId: invite.id,
      payload: { email, site: input.site, trialDays },
    });
    const emailSent = await LawyerInviteSvc.sendInvite(invite, token);
    return { ...toAdminLawyerInvite(invite, now), emailSent };
  }

  /** POST /api/admin/lawyer-invites/bulk: several addresses at once, on one site, with one trial
   * length and note. Each is invited as `create` would (its own row, audit entry and email), one
   * after another, and one refused address never stops the rest: the result says, per address in
   * the order given (repeats dropped), whether it was invited or why not. */
  static async createMany(
    input: { emails: string[]; site: LawyerCountry; trialDays?: number; note?: string },
    adminId: string,
    now: Date = new Date(),
  ): Promise<{ results: BulkInviteResult[]; invited: number; failed: number }> {
    const emails = [...new Set(input.emails.map(normalizeEmail).filter(Boolean))];
    const results: BulkInviteResult[] = [];
    for (const email of emails) {
      if (EMAIL.validate(email).error) {
        results.push({ email, status: "failed", code: "INVALID_EMAIL", message: "This isn't a valid email address." });
        continue;
      }
      try {
        const invite = await LawyerInviteSvc.create({ email, site: input.site, trialDays: input.trialDays, note: input.note }, adminId, now);
        results.push({ email, status: "invited", invite });
      } catch (err) {
        if (!(err instanceof HttpError)) logger.error("Bulk lawyer invite: one address failed", { err, site: input.site });
        results.push({
          email,
          status: "failed",
          code: err instanceof HttpError ? (err.code ?? "FAILED") : "FAILED",
          message: err instanceof HttpError ? err.message : "This invitation couldn't be created. Try again.",
        });
      }
    }
    const invited = results.filter((r) => r.status === "invited").length;
    return { results, invited, failed: results.length - invited };
  }

  /** GET /api/admin/lawyer-invites: one site's invites, newest first; every status unless one is given. */
  static async list(params: { site: LawyerCountry; status?: LawyerInviteViewStatus; page: number; limit: number }, now: Date = new Date()) {
    const tenantId = await TenantRepo.findIdByCode(params.site);
    if (!tenantId) throw new HttpError(`Unknown site ${params.site}`, 404);
    const { data, total } = await LawyerInviteRepo.listForAdmin({ tenantId, status: params.status, page: params.page, limit: params.limit }, now);
    return { data: data.map((i) => toAdminLawyerInvite(i, now)), total };
  }

  /** POST /api/admin/lawyer-invites/:id/resend: a fresh link with a new expiry, and a new trial
   * length when one is given. Pending (or expired) invites only; the old link stops working. */
  static async resend(id: string, { trialDays }: { trialDays?: number }, adminId: string, now: Date = new Date()) {
    const invite = await LawyerInviteSvc.findOrThrow(id);
    if (invite.status !== "PENDING") throw new HttpError(`This invitation is ${invite.status.toLowerCase()}`, 409, "INVITE_NOT_PENDING");
    await LawyerInviteSvc.assertInvitable(invite.email);

    const token = newToken();
    const rotated = await LawyerInviteRepo.rotate(id, { tokenHash: hashToken(token), expiresAt: expiryFrom(now), trialDays }, now);
    if (!rotated) throw new HttpError("This invitation is no longer pending", 409, "INVITE_NOT_PENDING");
    await SecurityAuditSvc.record({
      action: "admin.lawyer_invite.resent",
      actorId: adminId,
      targetType: "lawyer_invite",
      targetId: id,
      // The trial length, when the resend changed it: "30 → 45" in the audit log.
      payload: trialDays !== undefined && trialDays !== invite.trialDays ? { from: invite.trialDays, to: trialDays } : {},
    });
    const emailSent = await LawyerInviteSvc.sendInvite(rotated, token);
    return { ...toAdminLawyerInvite(rotated, now), emailSent };
  }

  /**
   * "Your invitation expires soon" to each lawyer whose pending link expires within
   * LAWYER_INVITE_REMINDER_HOURS, once per send (a resend clears reminderSentAt), run hourly by
   * LawyerInviteSweepQueue. Each invite is claimed before its email goes, with a new token in the
   * same step (only a hash is kept, so the first link can't be repeated): overlapping runs never
   * send twice, and the expiry stays where it was. An address that now has an account or a firm
   * invite is left alone: the invite can't be taken any more. How many were sent.
   */
  static async remindDue(now: Date = new Date()): Promise<number> {
    const due = await LawyerInviteRepo.findDueReminders(now, REMINDER_LEAD_MS, REMINDER_BATCH);
    let sent = 0;
    for (const invite of due) {
      try {
        if (!(await LawyerInviteSvc.invitable(invite.email))) continue;
        const token = newToken();
        const claimed = await LawyerInviteRepo.claimReminder(invite.id, hashToken(token), now);
        if (!claimed) continue;
        await SecurityAuditSvc.record({
          action: "system.lawyer_invite.reminded",
          actorId: null,
          targetType: "lawyer_invite",
          targetId: invite.id,
          payload: { email: invite.email, site: invite.tenant.code, expiresAt: invite.expiresAt.toISOString() },
        });
        if (await LawyerInviteSvc.sendReminder(claimed, token)) sent++;
      } catch (err) {
        logger.error("Lawyer invite: reminder failed", { err, inviteId: invite.id });
      }
    }
    return sent;
  }

  /** POST /api/admin/lawyer-invites/:id/revoke: the link stops working. Pending (or expired) only. */
  static async revoke(id: string, adminId: string, now: Date = new Date()) {
    const invite = await LawyerInviteSvc.findOrThrow(id);
    const revoked = invite.status === "PENDING" ? await LawyerInviteRepo.revoke(id, now) : null;
    if (!revoked) throw new HttpError(`This invitation is ${invite.status === "PENDING" ? "no longer pending" : invite.status.toLowerCase()}`, 409, "INVITE_NOT_PENDING");
    await SecurityAuditSvc.record({ action: "admin.lawyer_invite.revoked", actorId: adminId, targetType: "lawyer_invite", targetId: id });
    return toAdminLawyerInvite(revoked, now);
  }

  /** GET /api/lawyer-invites/:token: public, for the sign-up page's banner and locked email. The
   * same 404 for a token that never existed and one that was replaced by a resend. */
  static async lookup(token: string, now: Date = new Date()): Promise<LawyerInviteLookupDto> {
    const invite = token ? await LawyerInviteRepo.findByTokenHash(hashToken(token)) : null;
    if (!invite) throw new HttpError("Invite not found.", 404, "INVITE_NOT_FOUND");
    return {
      status: LOOKUP_STATUS[viewStatus(invite, now)],
      email: invite.email,
      site: invite.tenant.code,
      siteName: invite.tenant.name,
      trialDays: invite.trialDays,
    };
  }

  /** At the moment a lawyer account's email becomes verified (AuthSvc.autoApproveIfEnabled): takes
   * the live invite for that address on the account's site, if there is one, making the account
   * solo and held until its application is in. Approval is the caller's. Returns the invite, or
   * null when there was none to claim. */
  static async claim(user: { id: string; email: string; role: Role; tenantId: string | null }, now: Date = new Date()) {
    if (user.role !== "LAWYER" || !user.tenantId) return null;
    const invite = await LawyerInviteRepo.claim(user.id, normalizeEmail(user.email), user.tenantId, now);
    if (!invite) return null;
    // Set before the account's first session, but a process that already answered "never held" for
    // this account must ask again.
    PlanGateSvc.forgetNeverHeld(user.id);
    await AuthRepo.usersListChanged();
    await SecurityAuditSvc.record({
      action: "lawyer_invite.accepted",
      actorId: user.id,
      targetType: "lawyer_invite",
      targetId: invite.id,
      payload: { invitedById: invite.invitedById },
    });
    return invite;
  }

  /** The invite the account accepted, for LawyerProfileSvc.update to decide whether a first
   * submission skips the admin queue. */
  static async acceptedBy(userId: string) {
    return LawyerInviteRepo.findAcceptedBy(userId);
  }

  /**
   * An invited lawyer's first application has just been saved as VERIFIED (LawyerProfileSvc.update):
   * records the first verification (which opens the plan gate) and starts the free trial for the
   * invite's length, with the plan step skipped (planChosenAt). Audited and emailed once, by
   * whichever save recorded the first verification.
   */
  static async completeApplication(userId: string, invite: { id: string; trialDays: number; invitedById: string | null }, verifiedAt: Date) {
    const first = await LawyerProfileRepo.markFirstVerified(userId, verifiedAt);
    if (!first) return;
    const started = await AuthRepo.startPlanTrial(userId, verifiedAt, { chosenAfterVerification: true, days: invite.trialDays });
    await SecurityAuditSvc.record({
      action: "lawyer.application.auto_verified",
      actorId: userId,
      targetType: "user",
      targetId: userId,
      payload: { inviteId: invite.id, invitedById: invite.invitedById, trialDays: invite.trialDays, trialStarted: started },
    });
    if (started) await LawyerInviteSvc.sendTrialStarted(userId, invite.trialDays);
  }

  private static async findOrThrow(id: string) {
    const invite = await LawyerInviteRepo.findById(id);
    if (!invite) throw new HttpError("Invite not found.", 404, "INVITE_NOT_FOUND");
    return invite;
  }

  /** Whether the address could still take an invite: no account, no live firm invite. */
  private static async invitable(email: string): Promise<boolean> {
    return !(await AuthRepo.findByEmail(email)) && !(await OrganizationEmailInviteRepo.hasLiveInvite(email));
  }

  private static async assertInvitable(email: string) {
    if (await AuthRepo.findByEmail(email)) {
      throw new HttpError("This email already has an ilovelawyer account.", 409, "EMAIL_HAS_ACCOUNT");
    }
    if (await OrganizationEmailInviteRepo.hasLiveInvite(email)) {
      throw new HttpError("A law firm has already invited this email.", 409, "EMAIL_HAS_FIRM_INVITE");
    }
  }

  /** The invite email, with the link on the site's own lawyer app. Non-fatal: the invite is saved,
   * and the admin can resend; the result says whether it went. */
  private static async sendInvite(invite: AdminLawyerInviteRow, token: string): Promise<boolean> {
    try {
      const site = invite.tenant.code;
      const signupLink = `${emailLinkOrigin(site, null)}/signup?${LAWYER_INVITE_SIGNUP_PARAM}=${encodeURIComponent(token)}`;
      const expiresOn = formatDateTime(invite.expiresAt, site);
      const html = await renderTemplate("lawyer-invite", { trialDays: invite.trialDays, signupLink, expiresOn });
      const text = `ilovelawyer has invited you to join as a solo lawyer, with a ${invite.trialDays}-day free trial.\n\nCreate your account with this email address and fill in your lawyer application. Because we invited you, there's no review to wait for: your free trial starts as soon as your application is in.\n\nCreate your account: ${signupLink}\n\nThis invitation expires on ${expiresOn}.`;
      await sendEmail({ to: invite.email, subject: "You're invited to ilovelawyer", text, html });
      return true;
    } catch (err) {
      logger.error("Lawyer invite: email failed", { err, inviteId: invite.id });
      return false;
    }
  }

  /** The reminder email: the new link, and when it stops working. False when it couldn't be sent. */
  private static async sendReminder(invite: AdminLawyerInviteRow, token: string): Promise<boolean> {
    try {
      const site = invite.tenant.code;
      const signupLink = `${emailLinkOrigin(site, null)}/signup?${LAWYER_INVITE_SIGNUP_PARAM}=${encodeURIComponent(token)}`;
      const expiresOn = formatDateTime(invite.expiresAt, site);
      const html = await renderTemplate("lawyer-invite-reminder", { trialDays: invite.trialDays, signupLink, expiresOn });
      const text = `A reminder: ilovelawyer has invited you to join as a solo lawyer, with a ${invite.trialDays}-day free trial, and your invitation expires on ${expiresOn}.\n\nCreate your account with this email address before then. Here's a new link: the one in our first email no longer works.\n\nCreate your account: ${signupLink}`;
      await sendEmail({ to: invite.email, subject: "Your ilovelawyer invitation expires soon", text, html });
      return true;
    } catch (err) {
      logger.error("Lawyer invite: reminder email failed", { err, inviteId: invite.id });
      return false;
    }
  }

  /** Non-fatal: the application and the trial are saved by then. */
  private static async sendTrialStarted(userId: string, trialDays: number) {
    try {
      const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, name: true, planTrialEndsAt: true, tenant: { select: { code: true } } } });
      if (!user?.planTrialEndsAt) return;
      const endsOn = formatDateTime(user.planTrialEndsAt, user.tenant?.code);
      const appLink = `${emailLinkOriginForAccount({ role: "LAWYER", tenant: user.tenant }, null)}${APP_HOME_PATH}`;
      const html = await renderTemplate("lawyer-invite-trial-started", { name: user.name || "there", trialDays, endsOn, appLink });
      const text = `Thanks for completing your lawyer application. Your ${trialDays}-day free trial of ilovelawyer has started and ends on ${endsOn}.\n\nBefore it ends you can choose a plan to keep using the AI and creating cases.\n\nOpen ilovelawyer: ${appLink}`;
      await sendEmail({ to: user.email, subject: "Your free trial has started", text, html });
    } catch (err) {
      logger.error("Lawyer invite: trial-started email failed", { err, userId });
    }
  }
}

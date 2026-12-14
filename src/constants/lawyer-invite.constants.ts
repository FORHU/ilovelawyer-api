/** An admin's invitation to a lawyer (LawyerInviteSvc, docs/adr/0023). */

/** The free trial an invite gives when the admin doesn't choose another length. */
export const LAWYER_INVITE_TRIAL_DAYS = 30;

/** The longest trial an admin can give on an invite. */
export const LAWYER_INVITE_MAX_TRIAL_DAYS = 365;

/** How long an emailed invite link works. Resending starts it again. */
export const LAWYER_INVITE_EXPIRY_DAYS = 14;

/** Statuses as the admin list and the public lookup show them: EXPIRED is a PENDING invite past its
 * expiresAt, never a stored value. */
export const LAWYER_INVITE_VIEW_STATUSES = ["PENDING", "EXPIRED", "ACCEPTED", "REVOKED"] as const;
export type LawyerInviteViewStatus = (typeof LAWYER_INVITE_VIEW_STATUSES)[number];

/** Whether an invited lawyer's free trial is running: until it ends, their AI is unlimited
 * (AccountLimitsSvc, TierModelBudgetSvc). `lawyerInvite` is the accepted invite (User.lawyerInvite);
 * the trial starts when their application is approved on submission, so before that this is false. */
export function inviteTrialRunning(user: { lawyerInvite: unknown; planTrialEndsAt: Date | null }, now: Date = new Date()): boolean {
  return !!user.lawyerInvite && !!user.planTrialEndsAt && user.planTrialEndsAt > now;
}

/** The most addresses one bulk invite takes (POST /api/admin/lawyer-invites/bulk). Each is sent its
 * own email, one after another. Kept small on purpose (#78): every address gets a sign-up link
 * whose application is approved on submission, and a sent email can't be taken back, so a wrong
 * paste can't reach more than this many people. */
export const LAWYER_INVITE_BULK_MAX = 10;

/** How long before a pending invite's link expires the lawyer is reminded, once per send
 * (LawyerInviteSvc.remindDue, hourly). The admin list flags the invite as expiring soon from then. */
export const LAWYER_INVITE_REMINDER_HOURS = 24;

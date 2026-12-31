/** Every action the security audit log records (docs/adr/0006-security-audit-log.md) — Tier 1 of
 * the audit coverage plan: sign-in, membership and permission changes, admin actions, exports and
 * downloads, deletions. test/security-audit-coverage.spec.ts fails if one of these is never
 * written anywhere in src/, or if a mutating route is neither mapped to one nor exempted. */
export const SECURITY_AUDIT_ACTIONS = [
  // Authentication. auth.login carries payload.method (password, google, google_link, login_link,
  // password_reset, password_update, email_verification) and is written as FAILURE on a refused
  // attempt, with payload.reason.
  "auth.signup",
  "auth.signup_cancelled",
  "auth.login",
  "auth.logout",
  "auth.email_verified",
  "auth.password_reset_requested",
  "auth.password_reset",
  "auth.password_changed",
  "auth.google_linked",

  // The signed-in user's own account
  "account.profile_updated",
  "account.deletion_requested",
  "account.deletion_cancelled",
  "account.purged",
  "account.payment_card_updated",
  "consent.changed",
  "integration.connected",
  "integration.disconnected",
  // Client app email import (EPIC #982): a search of the connected Gmail inbox (payload carries
  // the result count, never the query or any content) and an attachment fetched from it.
  "gmail.searched",
  "gmail.attachment_downloaded",
  // An email (as a PDF) and/or its attachments copied from Gmail into a case as documents.
  "gmail.imported_to_case",
  "gmail.staged_for_case",
  // "Suggest by AI": the inbox searched for a case and the matches ranked by Intake (counts only).
  "gmail.suggested_for_case",

  // Organization membership and permissions
  "org.created",
  "org.updated",
  "org.ai_settings_updated",
  "org.member_invited",
  "org.invite_accepted",
  "org.invite_declined",
  "org.member_role_changed",
  "org.member_removed",
  "org.member_left",
  "org.archived",
  "org.deleted",
  "org.case_attached",
  "org.payment_card_updated",
  "case.access_granted",
  "case.access_revoked",
  "case.confidential_changed",
  "consultation.invite_created",
  "consultation.invite_accepted",
  "consultation.invite_deleted",
  "consultation.participant_removed",

  // Platform admin actions (ilovelawyer-admin)
  "admin.user.approved",
  "admin.user.denied",
  "admin.user.reactivated",
  "admin.user.blocked",
  "admin.user.unblocked",
  "admin.user.email_verified",
  "admin.user.tenant_changed",
  "admin.user.deleted",
  "admin.settings.ai_model_policy_changed",
  "admin.rating.hidden",
  "admin.settings.signup_auto_approve_changed",
  "admin.settings.video_allow_big_videos_changed",
  "admin.video_analysis.redriven",
  "case.video_analysis.retried",
  "admin.settings.plan_trial_days_changed",
  "admin.settings.account_topup_fee_changed",
  "admin.settings.account_topup_rate_changed",
  "admin.settings.payment_plan_created",
  "admin.settings.payment_plan_changed",
  "admin.settings.payment_plan_deactivated",
  "admin.settings.payment_plan_currency_changed",
  "admin.settings.client_price_created",
  "admin.settings.client_price_changed",
  "admin.settings.lawyer_price_created",
  "admin.settings.lawyer_price_changed",
  "admin.settings.client_promo_created",
  "admin.settings.client_promo_changed",
  // The practice areas lawyers pick from. Mapping or switching one off changes who is routed
  // client requests, so these are recorded.
  "admin.practice_area.created",
  "admin.practice_area.updated",
  "admin.practice_area.deleted",
  // The kinds of problem a client's case can be about. Like practice areas, they decide routing.
  "admin.case_area.created",
  "admin.case_area.updated",
  "admin.case_area.deleted",
  // The Support Chat's content: what clients are told. Saving the draft changes nothing for clients.
  "admin.support_content.draft_updated",
  "admin.support_content.published",
  "admin.support_content.rolled_back",
  "admin.kr_ai_transfer_notice.published",
  "admin.kr_ai_transfer_notice.draft_updated",
  // Support Tickets: a client or visitor asking for a person, an admin answering, and the sweep closing
  // one nobody answered. No message text is ever written here.
  "support_ticket.opened",
  "admin.support_ticket.replied",
  "admin.support_ticket.resolved",
  "admin.support_ticket.reopened",
  "system.support_ticket.auto_resolved",
  "admin.persona_routing_override.updated",
  "admin.jurisdiction_module.toggled",
  "admin.lawyer.verified",
  "admin.lawyer.rejected",
  // An admin's invitation to a lawyer (LawyerInviteSvc, docs/adr/0023). It stands in for both
  // reviews, so its acceptance and the application it verifies without an admin are recorded too.
  "admin.lawyer_invite.created",
  "admin.lawyer_invite.resent",
  "admin.lawyer_invite.revoked",
  "lawyer_invite.accepted",
  "lawyer.application.auto_verified",
  "admin.client_payment.refunded",
  "admin.organization_charge.refunded",
  "admin.quotation_payment.refunded",
  // An admin's decision on a Lawyer Exit where the lawyer claimed work done: how much goes back.
  "admin.lawyer_exit.decided",
  "admin.settings.payout_settings_changed",

  // A lawyer's wallet: where their earnings are paid out to, and money leaving it.
  "wallet.payout_account_started",
  "wallet.withdrawal_requested",

  // Client requests (the UK client-to-lawyer hand-off, docs/adr/0016): a lawyer's claim gives
  // them the claim-scoped party lookup, so taking it and losing it are both access changes.
  "client_request.claimed",
  "client_request.approved",
  "client_request.claim_lapsed",
  "client_request.parties_viewed",
  "client_request.intake_package_viewed",
  "client_request.released",
  // Retired with "copy to my workspace" (the lawyer's own Case is seeded at engagement now): no
  // longer written, kept so rows recorded before then keep their label and stay filterable.
  "client_request.copied",
  "client_request.ai_top_up_approved",
  "client_request.closed",

  // Money ilovelawyer gives back on its own, with no admin: a payment that came in after the request
  // had moved on. (A Lawyer Exit's refund is always an admin's decision.)
  "system.quotation_payment.refunded",

  // Exports and downloads
  "export.case_brief",
  // The client app's Case summary PDF of one of the client's own cases (ilovelawyer-client#137).
  "export.case_summary",
  "export.generated_document",
  "export.audit_log",
  "export.my_data",
  "export.user_data",
  "file.accessed",
  "email.sent",

  // Deletions
  "case.deleted",
  "document.deleted",
  "consultation.deleted",
  "consultation.message_deleted",
  "transcription.deleted",
  "note.deleted",
  /** Anything deleted from inside a case (a finding, witness, theory, timeline entry, ...) —
   * written by recordCaseItemDeletions on the case router, payload.route says which kind. */
  "case.item_deleted",
] as const;

export type SecurityAuditAction = (typeof SECURITY_AUDIT_ACTIONS)[number];

export type SecurityAuditTargetType =
  | "user"
  | "organization"
  | "invite"
  | "case"
  | "case_item"
  | "document"
  | "consultation"
  | "message"
  | "transcription"
  | "note"
  | "file"
  | "integration"
  | "tenant"
  | "persona_routing_override"
  | "jurisdiction_module"
  | "client_price"
  | "lawyer_price"
  | "client_promo"
  | "practice_area"
  | "case_area"
  | "support_content"
  | "support_ticket"
  | "quotation_payment"
  | "lawyer_exit"
  | "wallet"
  | "payout_settings"
  | "lawyer_invite";

/** How long rows are kept before SecurityAuditRetentionQueue deletes them: 7 years by default,
 * overridable with SECURITY_AUDIT_RETENTION_DAYS. Never below the 365-day floor the database
 * trigger enforces (security_audit_event migration) — a shorter setting is raised to it. */
export const SECURITY_AUDIT_RETENTION_FLOOR_DAYS = 365;
const DEFAULT_RETENTION_DAYS = 7 * 365;

export function securityAuditRetentionDays(env: string | undefined = process.env.SECURITY_AUDIT_RETENTION_DAYS): number {
  const parsed = env ? Number.parseInt(env, 10) : NaN;
  const days = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_RETENTION_DAYS;
  return Math.max(days, SECURITY_AUDIT_RETENTION_FLOOR_DAYS);
}

/** Most rows one PDF export of the audit log carries (about 200 pages) — a firm with more narrows
 * the date range or the activity filter. */
export const SECURITY_AUDIT_EXPORT_MAX_ROWS = 5_000;

/** How each action reads in the PDF export. English only, like the rest of the PDFs the API
 * renders; ilovelawyer-app's Organization page translates its own copy (locales/organization.json). */
export const SECURITY_AUDIT_ACTION_LABELS: Record<SecurityAuditAction, string> = {
  "auth.signup": "Signed up",
  "auth.signup_cancelled": "Abandoned signup removed",
  "auth.login": "Sign-in",
  "auth.logout": "Signed out",
  "auth.email_verified": "Email verified",
  "auth.password_reset_requested": "Password reset requested",
  "auth.password_reset": "Password reset",
  "auth.password_changed": "Password changed",
  "auth.google_linked": "Google sign-in connected",
  "account.profile_updated": "Profile updated",
  "account.deletion_requested": "Account deletion requested",
  "account.deletion_cancelled": "Account deletion cancelled",
  "account.purged": "Account deleted",
  "account.payment_card_updated": "Own payment card added or changed (solo lawyer)",
  "consent.changed": "Consent granted or withdrawn",
  "integration.connected": "Integration connected",
  "integration.disconnected": "Integration disconnected",
  "gmail.searched": "Gmail inbox searched",
  "gmail.attachment_downloaded": "Gmail attachment downloaded",
  "gmail.staged_for_case": "Gmail evidence staged for review",
  "gmail.imported_to_case": "Email from Gmail added to a case",
  "gmail.suggested_for_case": "Gmail searched by AI for a case",
  "org.created": "Organization created",
  "org.updated": "Organization details changed",
  "org.ai_settings_updated": "Organization AI settings changed",
  "org.member_invited": "Member invited",
  "org.invite_accepted": "Invite accepted",
  "org.invite_declined": "Invite declined",
  "org.member_role_changed": "Member role changed",
  "org.member_removed": "Member removed",
  "org.member_left": "Member left",
  "org.archived": "Organization archived for deletion",
  "org.deleted": "Organization deleted",
  "org.case_attached": "Case moved into organization",
  "org.payment_card_updated": "Payment card on file added or changed",
  "case.access_granted": "Case access granted",
  "case.access_revoked": "Case access revoked",
  "case.confidential_changed": "Case confidentiality changed",
  "consultation.invite_created": "Consultation invite created",
  "consultation.invite_accepted": "Consultation invite accepted",
  "consultation.invite_deleted": "Consultation invite revoked",
  "consultation.participant_removed": "Consultation participant removed",
  "admin.user.approved": "Account approved by ilovelawyer",
  "admin.user.denied": "Account denied by ilovelawyer",
  "admin.user.reactivated": "Account reactivated by ilovelawyer",
  "admin.user.blocked": "Account blocked by ilovelawyer",
  "admin.user.unblocked": "Account unblocked by ilovelawyer",
  "admin.user.email_verified": "Email verified by ilovelawyer",
  "admin.user.tenant_changed": "Region changed by ilovelawyer",
  "admin.user.deleted": "Account deleted by ilovelawyer",
  "admin.settings.plan_trial_days_changed": "Lawyer free trial duration changed",
  "admin.settings.signup_auto_approve_changed": "Signup auto-approval changed",
  "admin.settings.video_allow_big_videos_changed": "Big video analysis allowed or stopped",
  "admin.video_analysis.redriven": "Video analysis restarted from the dead-letter queue",
  "case.video_analysis.retried": "Video analysis tried again by a lawyer after it failed",
  "admin.settings.account_topup_fee_changed": "Account AI top-up fee changed",
  "admin.settings.account_topup_rate_changed": "Account AI top-up rate changed",
  "admin.settings.payment_plan_created": "Subscription tier created",
  "admin.settings.payment_plan_changed": "Subscription tier changed",
  "admin.settings.payment_plan_deactivated": "Subscription tier deactivated",
  "admin.settings.payment_plan_currency_changed": "Lawyer currency changed",
  "admin.settings.client_price_created": "Client app top-up pack created",
  "admin.settings.client_price_changed": "Client app price changed",
  "admin.settings.lawyer_price_created": "Lawyer AI top-up pack created",
  "admin.settings.lawyer_price_changed": "Lawyer introduction fee or top-up pack changed",
  "admin.settings.client_promo_created": "Client app promo code created",
  "admin.settings.client_promo_changed": "Client app promo code changed",
  "admin.practice_area.created": "Practice area added",
  "admin.practice_area.updated": "Practice area changed",
  "admin.practice_area.deleted": "Practice area deleted",
  "admin.case_area.created": "Client case type added",
  "admin.case_area.updated": "Client case type changed",
  "admin.case_area.deleted": "Client case type deleted",
  "admin.support_content.draft_updated": "Support Chat draft saved",
  "admin.support_content.published": "Support Chat content published",
  "admin.kr_ai_transfer_notice.published": "Korean AI transfer notice published",
  "admin.kr_ai_transfer_notice.draft_updated": "Korean AI transfer notice draft saved",
  "admin.support_content.rolled_back": "Support Chat content rolled back",
  "support_ticket.opened": "Support ticket opened",
  "admin.support_ticket.replied": "Support ticket answered",
  "admin.support_ticket.resolved": "Support ticket resolved",
  "admin.support_ticket.reopened": "Support ticket reopened",
  "system.support_ticket.auto_resolved": "Support ticket closed automatically after 7 days without a reply",
  "admin.settings.ai_model_policy_changed": "Tenant approved AI models changed",
  "admin.rating.hidden": "Lawyer rating hidden",
  "admin.persona_routing_override.updated": "Persona's model-routing override changed",
  "admin.jurisdiction_module.toggled": "Jurisdiction module switched",
  "admin.lawyer.verified": "Lawyer's client-request profile verified by ilovelawyer",
  "admin.lawyer.rejected": "Lawyer's client-request profile rejected by ilovelawyer",
  "admin.lawyer_invite.created": "Lawyer invited by ilovelawyer",
  "admin.lawyer_invite.resent": "Lawyer invitation resent by ilovelawyer",
  "admin.lawyer_invite.revoked": "Lawyer invitation revoked by ilovelawyer",
  "lawyer_invite.accepted": "Lawyer invitation accepted",
  "lawyer.application.auto_verified": "Lawyer application verified by invitation",
  "admin.client_payment.refunded": "Client app payment refunded by ilovelawyer",
  "admin.organization_charge.refunded": "Introduction fee or AI top-up refunded by ilovelawyer",
  "admin.quotation_payment.refunded": "Client's payment for a quote refunded by ilovelawyer",
  "admin.lawyer_exit.decided": "Refund decided for a lawyer who couldn't continue",
  "admin.settings.payout_settings_changed": "Platform fee, earnings hold or minimum withdrawal changed",
  "wallet.payout_account_started": "Payout account set up or updated",
  "wallet.withdrawal_requested": "Withdrawal from the wallet requested",
  "client_request.claimed": "Client request accepted",
  "client_request.approved": "Client request approved by the lawyer the client chose (conflict check confirmed)",
  "client_request.claim_lapsed": "Hold on a client request lapsed",
  "client_request.parties_viewed": "Party names viewed for a conflict check",
  "client_request.intake_package_viewed": "Client's intake package viewed",
  "client_request.released": "Client request given back",
  "client_request.copied": "Engaged client's case copied to the lawyer's workspace",
  "client_request.ai_top_up_approved": "AI top-up approved for an engagement and charged to the card",
  "client_request.closed": "Engagement closed, lawyer's access removed",
  "system.quotation_payment.refunded": "Client's payment for a quote refunded automatically",
  "export.case_brief": "Case brief exported",
  "export.case_summary": "Case summary downloaded by the client",
  "export.generated_document": "Document generated",
  "export.audit_log": "Audit log exported",
  "export.my_data": "Personal data exported by the account owner",
  "export.user_data": "Personal data exported by an admin on someone's behalf",
  "file.accessed": "File opened or downloaded",
  "email.sent": "Email sent through ilovelawyer",
  "case.deleted": "Case deleted",
  "document.deleted": "Document deleted",
  "consultation.deleted": "Consultation deleted",
  "consultation.message_deleted": "Consultation message deleted",
  "transcription.deleted": "Transcription deleted",
  "note.deleted": "Note deleted",
  "case.item_deleted": "Item deleted from a case",
};
/** Rows per page of the audit log list — the app shows 20 at a time and never asks for more. */
export const SECURITY_AUDIT_PAGE_SIZE_MAX = 20;

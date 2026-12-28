import crypto from "crypto";
import jwt from "jsonwebtoken";
import { Prisma, type CaseLawyerInviteStatus } from "@prisma/client";
import prisma from "../lib/prisma";
import HttpError from "../utils/http-error";
import CaseLawyerInviteRepo from "../repositories/case-lawyer-invite.repository";
import ClientRequestRepo from "../repositories/client-request.repository";
import ClientCaseRepo from "../repositories/client-case.repository";
import AuthRepo from "../repositories/auth.repository";
import TenantRepo from "../repositories/tenant.repository";
import PaymentPlanSvc from "./payment-plan.service";
import CaseSeedSvc from "./case-seed.service";
import CaseBriefExportSvc from "./case-brief-export.service";
import NotificationSvc from "./notification.service";
import { normalizeEmail } from "../utils/auth.utils";
import { CASE_LAWYER_INVITE_EXPIRY_MS } from "../constants/case-lawyer-invite.constants";
import logger from "../utils/logger";
import { sendEmail } from "../utils/mailer";
import { renderTemplate } from "../utils/template";
import { emailLinkOriginForAccount } from "../utils/tenant-host";
import loginToken from "../utils/loginToken";
import { ACCESS_TOKEN_SECRET } from "../config";
import type { TenantCode } from "../types/tenant-code";

/** `redeem`'s consent-capture fields on the ClientRequest it creates: this is a client inviting
 * their own named lawyer, not the marketplace consent flow, so it gets its own fixed version
 * string rather than reusing CLIENT_REQUEST_CONSENT_VERSION. */
const OWN_LAWYER_INVITE_CONSENT_VERSION = "own-lawyer-invite-1";

/** `CASE_ALREADY_HAS_LAWYER` covers any open ClientRequest on the case (ClientRequestRepo.findOpenForCase),
 * not only an ENGAGED one: a marketplace request still in flight (REQUESTED/ROUTED/CONFIRMED) is a
 * lawyer the client is already in the middle of hiring, and redeeming past it would let that request
 * later engage too. `NOT_A_LAWYER`: the account redeeming isn't a lawyer account (e.g. the client
 * opening their own link while signed in). */
export type RedeemResult =
  | { requestId: string; caseId: string }
  | { error: "INVITE_NOT_FOUND" | "INVITE_ALREADY_USED" | "INVITE_EXPIRED" | "INVITE_EMAIL_MISMATCH" | "CASE_ALREADY_HAS_LAWYER" | "CASE_NOT_FOUND" | "NOT_A_LAWYER" };

/** `startPreview`'s outcome: a token to sign the browser in as the guest, plus the case it can
 * now read. `EMAIL_REQUIRED` is a link invite's first open with no email given — distinct from
 * `INVITE_EMAIL_MISMATCH` (an email invite opened by the wrong address), since the caller shows
 * a form for the first and a plain refusal for the second. */
export type PreviewResult =
  | { accessToken: string; refreshToken: string; caseId: string }
  | { error: "INVITE_NOT_FOUND" | "INVITE_ALREADY_USED" | "INVITE_EXPIRED" | "INVITE_REVOKED" | "INVITE_EMAIL_MISMATCH" | "EMAIL_REQUIRED" | "CASE_NOT_FOUND" };

/** The invite as the client app reads it (InviteStatusDto in the contract): just enough to show
 * where it stands, never the token (that's only ever handed back once, at creation). */
export interface InviteStatusDto {
  status: CaseLawyerInviteStatus;
  email: string | null;
  expiresAt: Date;
  acceptedAt: Date | null;
  revokedAt: Date | null;
}

/** What the public signup page shows about an invite. Deliberately narrow: no case details beyond its
 * name, no client surname, never the token. */
export interface SignupLookupDto {
  status: "valid" | "expired" | "revoked" | "accepted";
  clientFirstName: string;
  caseName: string;
  email: string | null;
}

const SIGNUP_STATUS: Record<CaseLawyerInviteStatus, SignupLookupDto["status"]> = {
  PENDING: "valid",
  ACCEPTED: "accepted",
  REVOKED: "revoked",
  EXPIRED: "expired",
};

/**
 * Sends the lawyer their invite email: a signup link locked to their email, carrying the invite
 * token, on the lawyer app's site-correct origin.
 *
 * The invitee isn't a lawyer yet (no tenant of their own), and the inviting client is on the
 * client app with no lawyer-tenant concept either — so the site the link should open on is the
 * client's own tenant (the site their case already lives on), exactly the resolution
 * ClientRequestNotifySvc.siteOfUser/lawyerInboxLink already use for a marketplace client request's
 * lawyer-facing emails (`src/services/client-request-notify.service.ts`): `client.tenant?.code ??
 * "UK"` feeds `emailLinkOriginForAccount({ role: "LAWYER", tenant: { code: site } }, null)`. Same
 * shape here, reused rather than reinvented.
 */
async function sendInviteEmail(invite: { token: string; email: string; clientId: string; caseId: string }): Promise<void> {
  const [client, kase] = await Promise.all([
    prisma.user.findUnique({ where: { id: invite.clientId }, select: { name: true, username: true, tenant: { select: { code: true } } } }),
    prisma.case.findUnique({ where: { id: invite.caseId }, select: { caseName: true } }),
  ]);
  const clientName = (client?.name ?? "").trim().split(/\s+/)[0] || client?.username || "Your client";
  const caseName = kase?.caseName ?? "their case";
  const site = client?.tenant?.code ?? "UK";
  const origin = emailLinkOriginForAccount({ role: "LAWYER", tenant: { code: site } }, null);

  // The read-only preview (startPreview, T4/T12 on ilovelawyer-app) rather than straight to
  // signup — an invited lawyer sees Studio/Library/Terminal on the real case before being asked
  // to create an account at all. The invite row's own `email` auto-starts the preview on that
  // page; nothing else needs to ride in the URL.
  const html = await renderTemplate("case-lawyer-invite-signup", {
    clientName,
    caseName,
    signupLink: `${origin}/invite/${invite.token}`,
  });
  await sendEmail({ to: invite.email, subject: `${clientName} has invited you to represent them on ilovelawyer`, html });
}

/**
 * A client inviting their own lawyer onto a case (client-invites-own-lawyer): a link or email
 * invite, superseding any still-pending one on the case, so a case ever has at most one live
 * invite. Blocked while the case has any open ClientRequest — an ENGAGED lawyer, or a marketplace
 * request still in flight — the same "at most one open request per case" invariant
 * ClientRequestSvc's REQUEST_ALREADY_OPEN enforces, checked again at redemption.
 */
export default class CaseLawyerInviteSvc {
  /** A shareable link invite: the client sends the token themselves. */
  static async createLinkInvite(clientId: string, caseId: string): Promise<{ token: string; expiresAt: Date }> {
    return CaseLawyerInviteSvc.createInvite(clientId, caseId, null);
  }

  /** An invite emailed straight to the lawyer: a signup link locked to their email, carrying the
   * invite token. */
  static async createEmailInvite(clientId: string, caseId: string, email: string): Promise<{ token: string; expiresAt: Date }> {
    const invite = await CaseLawyerInviteSvc.createInvite(clientId, caseId, email);
    await sendInviteEmail({ token: invite.token, email, clientId, caseId });
    return invite;
  }

  /** Revokes any pending invite on the case and creates the new one in its place, in one
   * transaction, so the case never has two live invites even if this races. A live preview on the
   * invite being replaced is handed over to the new one (`handOverPreview`, T10) rather than
   * discarded — this is a supersede, not a revoke; the lawyer's preview session carries forward. */
  private static async createInvite(clientId: string, caseId: string, email: string | null): Promise<{ token: string; expiresAt: Date }> {
    await CaseLawyerInviteSvc.assertOwnsCase(clientId, caseId);
    await CaseLawyerInviteSvc.assertNoLiveLawyer(caseId);
    const expiresAt = new Date(Date.now() + CASE_LAWYER_INVITE_EXPIRY_MS);

    const superseded = await CaseLawyerInviteRepo.findPendingForCase(caseId);
    const handedOver =
      superseded?.previewCaseId && superseded.previewUserId
        ? await CaseLawyerInviteSvc.handOverPreview({ previewCaseId: superseded.previewCaseId, previewUserId: superseded.previewUserId, previewEmail: superseded.previewEmail }, expiresAt)
        : null;

    const invite = await prisma.$transaction(async (tx) => {
      await CaseLawyerInviteRepo.revokePendingForCase(caseId, tx);
      return CaseLawyerInviteRepo.create(
        {
          caseId,
          clientId,
          email,
          token: crypto.randomUUID(),
          expiresAt,
          ...(handedOver ?? {}),
        },
        tx,
      );
    });
    return { token: invite.token, expiresAt: invite.expiresAt };
  }

  /** The case's current invite, however it stands — null once there's never been one. Reports the
   * most recent invite on the case regardless of status, so the client sees ACCEPTED/REVOKED/EXPIRED
   * outcomes too, not only a still-outstanding PENDING one. */
  static async getCurrentForCase(clientId: string, caseId: string): Promise<InviteStatusDto | null> {
    await CaseLawyerInviteSvc.assertOwnsCase(clientId, caseId);
    const invite = await CaseLawyerInviteRepo.findLatestForCase(caseId);
    if (!invite) return null;
    return { status: invite.status, email: invite.email, expiresAt: invite.expiresAt, acceptedAt: invite.acceptedAt, revokedAt: invite.revokedAt };
  }

  /** Public, unauthenticated: resolves an invite token for the signup page. A PENDING invite past its
   * expiry is marked EXPIRED on read (lazy expiry) and reported as "expired". Never redeems the invite. */
  static async lookupForSignup(token: string): Promise<SignupLookupDto> {
    const invite = await CaseLawyerInviteRepo.findByToken(token);
    if (!invite) throw new HttpError("Invite not found.", 404, "INVITE_NOT_FOUND");

    let status: CaseLawyerInviteStatus = invite.status;
    if (invite.status === "PENDING" && invite.expiresAt < new Date()) {
      const { count } = await CaseLawyerInviteRepo.markExpired(invite.id);
      if (count > 0) await CaseLawyerInviteSvc.discardPreview(invite);
      status = "EXPIRED";
    }

    const [client, kase] = await Promise.all([
      prisma.user.findUnique({ where: { id: invite.clientId }, select: { name: true, username: true } }),
      prisma.case.findUnique({ where: { id: invite.caseId }, select: { caseName: true } }),
    ]);
    // The invite points at a client or case that's gone: from the public caller's side that's the
    // same as a token that doesn't exist, so it gets the same clean 404 rather than a 500.
    if (!client || !kase) throw new HttpError("Invite not found.", 404, "INVITE_NOT_FOUND");
    // There's no stored first-name field on User: this is a best-effort split of the full `name`,
    // falling back to `username` when `name` is empty or null.
    const clientFirstName = (client.name ?? "").trim().split(/\s+/)[0] || client.username;

    return { status: SIGNUP_STATUS[status], clientFirstName, caseName: kase.caseName, email: invite.email };
  }

  /**
   * Builds (or reuses) the invited lawyer's read-only preview: a guest account and a seeded copy
   * of the client's case, so a browser can show Studio/Library/Terminal before the lawyer has
   * signed up at all (invited-lawyer-preview plan, T4). Never redeems the invite — status stays
   * PENDING — and never throws for any of the listed outcomes, same convention as `redeem`: a
   * bad, stale or not-yet-emailed token is "nothing to show", not a 500.
   *
   * Idempotent under a double-click or two concurrent first-opens: both build a guest+case, but
   * only one write to `previewCaseId` wins (CaseLawyerInviteRepo.setPreviewIfUnset's guarded
   * update); the loser discards its own guest and case and reissues a token for the winner's
   * instead, so the invite only ever points at one seeded case no matter how many opens race.
   */
  static async startPreview(token: string, email?: string): Promise<PreviewResult> {
    const invite = await CaseLawyerInviteRepo.findByToken(token);
    if (!invite) return { error: "INVITE_NOT_FOUND" };

    if (invite.status === "ACCEPTED") return { error: "INVITE_ALREADY_USED" };
    if (invite.status === "REVOKED") return { error: "INVITE_REVOKED" };
    if (invite.status === "EXPIRED") return { error: "INVITE_EXPIRED" };
    if (invite.expiresAt < new Date()) {
      const { count } = await CaseLawyerInviteRepo.markExpired(invite.id);
      if (count > 0) await CaseLawyerInviteSvc.discardPreview(invite);
      return { error: "INVITE_EXPIRED" };
    }

    // Email-locked invite: the opener must match it. Link invite: the opener must give one on
    // first open — captured as previewEmail below — but a later open (a reload, a second device)
    // reuses it rather than asking again.
    let previewEmail = invite.previewEmail;
    if (invite.email) {
      if (!email || normalizeEmail(invite.email) !== normalizeEmail(email)) return { error: "INVITE_EMAIL_MISMATCH" };
      previewEmail = invite.email;
    } else if (!previewEmail) {
      if (!email) return { error: "EMAIL_REQUIRED" };
      previewEmail = email;
    }

    if (invite.previewCaseId && invite.previewUserId) {
      return CaseLawyerInviteSvc.reissuePreviewToken(invite.previewUserId, invite.previewCaseId, invite.expiresAt);
    }

    // Same "archived/gone source case" refusal as redeem — a preview has nothing to seed from.
    const sourceCase = await prisma.case.findUnique({ where: { id: invite.caseId }, select: { id: true, status: true } });
    if (!sourceCase || sourceCase.status !== "ACTIVE") return { error: "CASE_NOT_FOUND" };

    // The guest's site is the client's own tenant — same resolution sendInviteEmail uses for the
    // signup link's origin. There's no lawyer-tenant concept yet for someone who hasn't signed up.
    const client = await prisma.user.findUnique({ where: { id: invite.clientId }, select: { tenant: { select: { code: true } } } });
    const site = (client?.tenant?.code as TenantCode | undefined) ?? "UK";
    const tenantId = await TenantRepo.findIdByCode(site);
    if (!tenantId) throw new HttpError(`No Tenant seeded for code "${site}"`, 500);
    const paymentPlanId = await PaymentPlanSvc.defaultIdForTenant(tenantId);

    const guestId = crypto.randomUUID();
    await AuthRepo.createPreviewGuest({
      id: guestId,
      username: `preview.${guestId.slice(0, 8)}`,
      email: `preview-${guestId}@preview.invalid`,
      tenantId,
      paymentPlanId,
      trialExpiresAt: invite.expiresAt,
    });

    const seeded = await CaseSeedSvc.seed({ sourceCaseId: invite.caseId, lawyerId: guestId, organizationId: null });

    const stored = await CaseLawyerInviteRepo.setPreviewIfUnset(invite.id, { previewCaseId: seeded.caseId, previewUserId: guestId, previewEmail });
    if (stored.count === 0) {
      // Lost the race: another call's write landed first. This guest and case are now unused —
      // discard them and reissue a token for the winner's instead, rather than leaving an orphan
      // guest account and case copy with nothing accounting for them.
      await CaseSeedSvc.discard(seeded.caseId);
      await prisma.user.delete({ where: { id: guestId } }).catch((err) => {
        logger.error("CaseLawyerInviteSvc.startPreview: failed to clean up a losing race's guest user", { err, guestId });
      });
      const winner = await CaseLawyerInviteRepo.findByToken(token);
      if (!winner?.previewCaseId || !winner.previewUserId) return { error: "INVITE_NOT_FOUND" };
      return CaseLawyerInviteSvc.reissuePreviewToken(winner.previewUserId, winner.previewCaseId, winner.expiresAt);
    }

    // One PDF brief, generated now rather than left for the guest to ask for: Generate case
    // brief is itself an AI_READS route (free-credit.middleware), which previewOnlyDenyWrites
    // refuses for this account same as a write — the guest could never generate their own. Best
    // effort: a guest with no pre-made brief still gets the read-only case/Terminal/library,
    // Studio's own Generate tab's error just isn't one they can act on.
    try {
      await CaseBriefExportSvc.export(seeded.caseId, guestId, "pdf");
    } catch (err) {
      logger.error("CaseLawyerInviteSvc.startPreview: failed to pre-generate the preview guest's case brief", { err, caseId: seeded.caseId });
    }

    return CaseLawyerInviteSvc.reissuePreviewToken(guestId, seeded.caseId, invite.expiresAt);
  }

  /** Signs the browser in as the preview guest, bounded by the invite's own `expiresAt` rather
   * than the usual session lifetime — the preview stops working the moment the invite would have,
   * same as a trial guest's session stops at `trialExpiresAt` (TrialSvc.start). */
  private static async reissuePreviewToken(userId: string, caseId: string, expiresAt: Date): Promise<PreviewResult> {
    const remainingMs = expiresAt.getTime() - Date.now();
    if (remainingMs <= 0) return { error: "INVITE_EXPIRED" };
    const { refreshToken } = loginToken(userId, false);
    const accessToken = jwt.sign({ userId }, ACCESS_TOKEN_SECRET, { expiresIn: Math.max(Math.floor(remainingMs / 1000), 1) });
    await AuthRepo.createSession(userId, refreshToken, expiresAt);
    return { accessToken, refreshToken, caseId };
  }

  /**
   * The lawyer redeeming their invite token, right after signing up/in (Task 8 calls this from the
   * auth flow): attaches them to the case for real — a fresh, lawyer-owned Case seeded from the
   * client's (CaseSeedSvc.seed), and an ENGAGED ClientRequest+ClientRequestClaim so the rest of the
   * platform (billing exemptions, `findEngagedLawyerForCase`, the client's case page) sees this
   * exactly like a marketplace engagement. Never throws for any of the listed outcomes — Task 8's
   * caller must be able to treat a bad or stale invite as "nothing to attach" and carry on.
   *
   * Transaction-nesting note: `CaseSeedSvc.seed` opens its own `prisma.$transaction` (and makes
   * network calls to S3 before that), so it can't run inside this method's own transaction — Prisma
   * doesn't support composing two separate `$transaction` calls into one atomic unit, and even if it
   * did, holding a transaction open across S3 round-trips would be its own problem (seed's own
   * comments make the same call for its own writes). So `seed()` runs first, as its own atomic unit,
   * and only once it has succeeded does this method open its own transaction to create the
   * ClientRequest/Claim (with `lawyerCaseId` already known) and mark the invite ACCEPTED (guarded,
   * so a race that already consumed the invite rolls this transaction back). If this method's own
   * transaction fails or loses a race *after* `seed()` already committed a new Case, that Case is
   * discarded (CaseSeedSvc.discard, best effort) whatever the failure was, and a genuine exception
   * is still rethrown. The alternative (create the ClientRequest first, seed second) was worse:
   * it risks a live ENGAGED request with no case behind it, which every other read of "is this case
   * attached" would trip over.
   */
  static async redeem(user: { id: string; email: string }, token: string): Promise<RedeemResult> {
    const invite = await CaseLawyerInviteRepo.findByToken(token);
    if (!invite) return { error: "INVITE_NOT_FOUND" };

    if (invite.status !== "PENDING") return { error: "INVITE_ALREADY_USED" };
    if (invite.expiresAt < new Date()) {
      const { count } = await CaseLawyerInviteRepo.markExpired(invite.id);
      if (count > 0) await CaseLawyerInviteSvc.discardPreview(invite);
      return { error: "INVITE_EXPIRED" };
    }

    // Only a lawyer account can become the lawyer on a case: a client (or anyone else) signing in
    // with the link — the inviting client opening their own link, say — gets nothing, and the
    // invite stays PENDING for the lawyer it was meant for.
    const redeemer = await prisma.user.findUnique({ where: { id: user.id }, select: { role: true } });
    if (redeemer?.role !== "LAWYER") return { error: "NOT_A_LAWYER" };

    if (invite.email && normalizeEmail(invite.email) !== normalizeEmail(user.email)) {
      return { error: "INVITE_EMAIL_MISMATCH" };
    }

    // Any open request, not only an ENGAGED one (ClientRequestRepo.findOpenForCase, the platform's
    // "at most one open request per case" check): a marketplace request still in flight would
    // otherwise settle to ENGAGED later, alongside this one.
    const open = await ClientRequestRepo.findOpenForCase(invite.caseId);
    if (open) return { error: "CASE_ALREADY_HAS_LAWYER" };

    // CaseSeedSvc.seed does no validation of the source case at all (by design — that's this
    // method's job): a case that's gone, or archived out from under a live invite, isn't a valid
    // seed source. ARCHIVED is the only other status Case has (CaseStatus); treat it the same as
    // deleted, since an archived case is one the client has put away, not one to attach a lawyer to.
    const sourceCase = await prisma.case.findUnique({ where: { id: invite.caseId }, select: { id: true, status: true } });
    if (!sourceCase || sourceCase.status !== "ACTIVE") return { error: "CASE_NOT_FOUND" };

    // A preview already built this case (startPreview, T4) — transfer it rather than seeding a
    // second copy, so the case id the lawyer ends up owning is the one they were already reading.
    // Nobody opened the link: seed exactly as before, the existing path's fallback.
    const isTransfer = Boolean(invite.previewCaseId && invite.previewUserId);
    const seeded = isTransfer
      ? await CaseLawyerInviteSvc.transferPreviewCase(invite.previewCaseId!, user.id)
      : await CaseSeedSvc.seed({ sourceCaseId: invite.caseId, lawyerId: user.id, organizationId: null });

    // From here on the Case exists in the lawyer's name: every way out that doesn't attach it to
    // the ClientRequest below — a lost race (the two converted HttpErrors) or any other failure (a
    // lock-wait or interactive-transaction timeout, more reachable now that redeems wait on each
    // other's case lock; a DB error) — must discard it, or a full copy of the client's case and
    // documents is left with nothing accounting for it. CaseSeedSvc.discard never throws, so the
    // cleanup can't mask the original error, which is rethrown unchanged. A transfer also clears
    // the invite's now-dangling preview columns and retires the guest, which a fresh seed has
    // neither of.
    let result: RedeemResult;
    try {
      result = await CaseLawyerInviteSvc.attachSeeded(invite, user.id, seeded.caseId);
    } catch (err) {
      await CaseLawyerInviteSvc.abandonAttempt(seeded.caseId, isTransfer ? invite : null);
      throw err;
    }

    if ("error" in result) {
      // The transaction rolled back, so the Case (and its Document/File rows) never got a
      // ClientRequest pointing at it — clean it up rather than leaving a full copy of the client's
      // case and documents orphaned (a real privacy concern: e.g. the client revokes the invite
      // while this redeem is mid-flight, the lawyer loses the race, but would otherwise keep a copy
      // of the case forever with nothing accounting for it).
      await CaseLawyerInviteSvc.abandonAttempt(seeded.caseId, isTransfer ? invite : null);
      return result;
    }

    if (isTransfer) {
      // The guest's own session(s) and account are no longer needed — the real lawyer now owns
      // the case under their own account. Best-effort: a failure here is an orphaned guest
      // account, not a correctness problem, so it's logged rather than failing a redeem that has
      // already succeeded.
      await AuthRepo.deleteSessionsByUserId(invite.previewUserId!);
      await prisma.user.delete({ where: { id: invite.previewUserId! } }).catch((err) => {
        logger.error("CaseLawyerInviteSvc.redeem: failed to retire the preview guest after transfer", { err, guestUserId: invite.previewUserId });
      });
    }

    // Honest about what the lawyer has: their own copy of the case as it was when they joined, not
    // a live view — documents the client adds afterwards don't reach it (a one-time seed).
    await NotificationSvc.create({
      userId: invite.clientId,
      type: "CASE_UPDATE",
      title: "Your lawyer has joined ilovelawyer",
      message: "Your lawyer has joined ilovelawyer and has a copy of your case as it was when they joined. Anything you add from now on isn't shared with them automatically.",
      link: `/cases/${invite.caseId}`,
    }).catch((err) => logger.error("CaseLawyerInviteSvc.redeem: failed to notify client", { err, caseId: invite.caseId }));
    await NotificationSvc.create({
      userId: user.id,
      type: "CASE_UPDATE",
      title: "You're attached to your client's case",
      message: "You've joined your client's case through their invite. You have your own copy of it, as it was when you joined.",
      link: `/homepage/case-portfolio/${result.caseId}`,
    }).catch((err) => logger.error("CaseLawyerInviteSvc.redeem: failed to notify lawyer", { err, lawyerId: user.id }));

    return result;
  }

  /** redeem's transfer path (T9): reassigns the preview's seeded Case and its Documents to the
   * real lawyer in place, rather than seeding a second copy — the case id the lawyer ends up
   * owning is the exact one they were reading as a guest. Sets `previewOnly` on the real account
   * too (cleared later by LawyerVerificationSvc.verify, T11): the lawyer is signed in for real
   * now, but still read-only until verified, same as any other newly-redeemed invite without a
   * preview — the difference is only which Case they land on. */
  private static async transferPreviewCase(caseId: string, lawyerId: string): Promise<{ caseId: string }> {
    await prisma.$transaction(async (tx) => {
      await tx.case.update({ where: { id: caseId }, data: { userId: lawyerId, organizationId: null } });
      await tx.document.updateMany({ where: { caseId }, data: { userId: lawyerId, organizationId: null } });
      await tx.user.update({ where: { id: lawyerId }, data: { previewOnly: true } });
    });
    return { caseId };
  }

  /** Cleans up a redeem attempt that didn't attach — same disposal either way (CaseSeedSvc.discard
   * never throws), but a transfer attempt also has an invite row still pointing at the now-deleted
   * case and a guest account with nothing left to preview: cleared and retired here, or the next
   * open of a dead invite would 500 trying to reissue a token for a case that's gone. */
  private static async abandonAttempt(caseId: string, transferredFrom: { id: string; previewUserId: string | null } | null): Promise<void> {
    await CaseSeedSvc.discard(caseId);
    if (!transferredFrom) return;
    await CaseLawyerInviteRepo.clearPreview(transferredFrom.id);
    if (transferredFrom.previewUserId) {
      await prisma.user.delete({ where: { id: transferredFrom.previewUserId } }).catch((err) => {
        logger.error("CaseLawyerInviteSvc: failed to clean up a preview guest after a failed transfer", { err, guestUserId: transferredFrom.previewUserId });
      });
    }
  }

  /** redeem's own transaction, once seed() has made the lawyer's Case: marks the invite ACCEPTED
   * (guarded), locks the client's case row and rechecks for an open request through it, then
   * writes the ENGAGED ClientRequest+Claim pointing at the seeded Case. A lost race comes back as
   * one of redeem's error outcomes (the transaction rolled back); anything else throws. */
  private static async attachSeeded(
    invite: { id: string; caseId: string; clientId: string; createdAt: Date },
    lawyerId: string,
    seededCaseId: string,
  ): Promise<RedeemResult> {
    return prisma.$transaction(async (tx) => {
      const marked = await CaseLawyerInviteRepo.markAccepted(invite.id, lawyerId, tx);
      if (marked.count === 0) {
        // Lost a race (accepted, revoked or lazily expired since the checks above, in the time
        // seed()'s S3 copies took): abort before writing anything else.
        throw new HttpError("Invite already used.", 409, "INVITE_ALREADY_USED");
      }

      // Lock the source case's row for the rest of this transaction, then repeat the open-request
      // check through it: the pre-seed check above only ran once, before seed()'s (possibly slow)
      // S3 copies, so a second invite on the same case — or a marketplace engagement reaching
      // ENGAGED, or a new marketplace request, in the meantime — could otherwise slip an open
      // ClientRequest past it and in underneath this one. The lock serializes any other writer
      // doing the same check against this case: whichever of two concurrent redeems gets here
      // first holds the row until it commits or rolls back, so the second one's recheck (run only
      // after it acquires the same lock) is guaranteed to see the first one's write once it's
      // allowed to proceed.
      // Correctness depends on Postgres's default READ COMMITTED isolation (each statement sees rows
      // committed before it started): under REPEATABLE READ/SERIALIZABLE the recheck below would
      // read this transaction's older snapshot and could miss the other writer's commit.
      const available = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Case" WHERE id = ${invite.caseId} AND "clientPurgeAt" IS NULL FOR UPDATE`;
      if (!available.length) throw new HttpError("Case not found", 404);
      const stillOpen = await ClientRequestRepo.findOpenForCase(invite.caseId, tx);
      if (stillOpen) throw new HttpError("This case already has a lawyer.", 409, "CASE_ALREADY_HAS_LAWYER");

      await ClientCaseRepo.clearChosenLawyer(invite.caseId, tx);
      const request = await tx.clientRequest.create({
        data: {
          caseId: invite.caseId,
          clientId: invite.clientId,
          status: "ENGAGED",
          note: "",
          consentVersion: OWN_LAWYER_INVITE_CONSENT_VERSION,
          consentAcceptedAt: invite.createdAt,
          requestedLawyerId: lawyerId,
          requestedOnly: true,
          engagedAt: new Date(),
        },
      });

      await tx.clientRequestClaim.create({
        data: {
          requestId: request.id,
          lawyerId,
          organizationId: null,
          claimedAt: new Date(),
          expiresAt: new Date(),
          outcome: "ENGAGED",
          lawyerCaseId: seededCaseId,
        },
      });

      return { requestId: request.id, caseId: seededCaseId };
    }).catch((err): RedeemResult => {
      if (err instanceof HttpError && err.code === "INVITE_ALREADY_USED") return { error: "INVITE_ALREADY_USED" };
      if (err instanceof HttpError && err.code === "CASE_ALREADY_HAS_LAWYER") return { error: "CASE_ALREADY_HAS_LAWYER" };
      throw err;
    });
  }

  /** Revokes the case's pending invite. 404 INVITE_NOT_FOUND when there was none to revoke. An
   * explicit revoke (unlike supersede, see `createInvite`) means the client wants the invite gone,
   * preview included — discarded via `discardPreview`, same disposal as a lazy expiry. */
  static async revoke(clientId: string, caseId: string): Promise<void> {
    await CaseLawyerInviteSvc.assertOwnsCase(clientId, caseId);
    const pending = await CaseLawyerInviteRepo.findPendingForCase(caseId);
    if (!pending) throw new HttpError("There's no pending invite to revoke.", 404, "INVITE_NOT_FOUND");
    await CaseLawyerInviteRepo.revokePendingForCase(caseId);
    await CaseLawyerInviteSvc.discardPreview(pending);
  }

  /** Disposal for revoke and lazy expiry (invited-lawyer-preview, T10): a preview nobody will ever
   * reach again — CaseSeedSvc.discard removes the seeded case and its documents, the guest's
   * sessions are dropped, the guest account itself is deleted, and the invite's now-dangling
   * preview columns are cleared. A no-op when the invite never built a preview. */
  private static async discardPreview(invite: { id: string; previewCaseId: string | null; previewUserId: string | null }): Promise<void> {
    if (!invite.previewCaseId || !invite.previewUserId) return;
    await CaseSeedSvc.discard(invite.previewCaseId);
    await AuthRepo.deleteSessionsByUserId(invite.previewUserId);
    await prisma.user.delete({ where: { id: invite.previewUserId } }).catch((err) => {
      logger.error("CaseLawyerInviteSvc.discardPreview: failed to clean up a discarded invite's preview guest", { err, guestUserId: invite.previewUserId });
    });
    await CaseLawyerInviteRepo.clearPreview(invite.id);
  }

  /** Supersede's hand-over (invited-lawyer-preview, T10): `createInvite` revokes any still-PENDING
   * invite on the case before creating the new one, but a live preview on that old invite is a
   * lawyer who may already be mid-session on a real, seeded case — discarding it out from under
   * them (as `discardPreview` would) loses real state for no reason, since the new invite is for
   * the same case anyway. So the seeded case and its documents move to a fresh guest (never the
   * same guest id as the superseded invite, so nothing but these two writes needs to change), the
   * old guest's sessions and account are retired, and the new invite is created already carrying
   * the handed-over `previewCaseId`/`previewUserId`/`previewEmail`. */
  private static async handOverPreview(
    oldInvite: { previewCaseId: string; previewUserId: string; previewEmail: string | null },
    expiresAt: Date,
  ): Promise<{ previewCaseId: string; previewUserId: string; previewEmail: string | null }> {
    const oldGuest = await prisma.user.findUnique({ where: { id: oldInvite.previewUserId }, select: { tenantId: true, paymentPlanId: true } });
    if (!oldGuest || !oldGuest.tenantId) return { previewCaseId: oldInvite.previewCaseId, previewUserId: oldInvite.previewUserId, previewEmail: oldInvite.previewEmail };

    const newGuestId = crypto.randomUUID();
    await AuthRepo.createPreviewGuest({
      id: newGuestId,
      username: `preview.${newGuestId.slice(0, 8)}`,
      email: `preview-${newGuestId}@preview.invalid`,
      tenantId: oldGuest.tenantId,
      paymentPlanId: oldGuest.paymentPlanId,
      trialExpiresAt: expiresAt,
    });
    await prisma.$transaction([
      prisma.case.update({ where: { id: oldInvite.previewCaseId }, data: { userId: newGuestId } }),
      prisma.document.updateMany({ where: { caseId: oldInvite.previewCaseId }, data: { userId: newGuestId } }),
      // The pre-generated case brief (startPreview) names the old guest as its actor
      // (CaseBriefExport.userId, no cascade) — carry it to the new guest too, or the old guest's
      // delete below fails on that foreign key and leaves an orphaned guest no one accounts for.
      prisma.caseBriefExport.updateMany({ where: { caseId: oldInvite.previewCaseId, userId: oldInvite.previewUserId }, data: { userId: newGuestId } }),
    ]);
    await AuthRepo.deleteSessionsByUserId(oldInvite.previewUserId);
    await prisma.user.delete({ where: { id: oldInvite.previewUserId } }).catch((err) => {
      logger.error("CaseLawyerInviteSvc.handOverPreview: failed to retire the superseded invite's preview guest", { err, guestUserId: oldInvite.previewUserId });
    });
    return { previewCaseId: oldInvite.previewCaseId, previewUserId: newGuestId, previewEmail: oldInvite.previewEmail };
  }

  /** 404 when the case isn't the client's own (matches ClientRequestSvc/ClientCaseSvc's "Case not
   * found" convention for a client reaching for a case that isn't theirs). */
  private static async assertOwnsCase(clientId: string, caseId: string): Promise<void> {
    const row = await prisma.case.findFirst({ where: { id: caseId, userId: clientId }, select: { id: true } });
    if (!row) throw new HttpError("Case not found", 404);
  }

  /** Refuses a new invite while the case has any open ClientRequest (ClientRequestRepo.findOpenForCase,
   * the same "at most one open request per case" check ClientRequestSvc's REQUEST_ALREADY_OPEN is
   * built on): 409 CASE_HAS_LAWYER when a lawyer is already ENGAGED on it; 409 REQUEST_ALREADY_OPEN —
   * the code the client app already knows from asking for a marketplace lawyer — when a marketplace
   * request is still in flight, so the client withdraws that one first rather than end up hiring
   * two lawyers. */
  private static async assertNoLiveLawyer(caseId: string): Promise<void> {
    const open = await ClientRequestRepo.findOpenForCase(caseId);
    if (!open) return;
    if (open.status === "ENGAGED") throw new HttpError("This case already has a lawyer. End that engagement before inviting another.", 409, "CASE_HAS_LAWYER");
    throw new HttpError("You've already asked for a lawyer on this case. Withdraw that request before inviting your own lawyer.", 409, "REQUEST_ALREADY_OPEN", {
      openRequestId: open.id,
    });
  }
}

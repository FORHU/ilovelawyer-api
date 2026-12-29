import { purgeAccount } from "./account-purge.repository";
import { tenantOwnership } from "../context/admin-tenant";
import prisma from "../lib/prisma";
import { ApprovalStatus, Prisma, Role } from "@prisma/client";
import { redis } from "../lib/redis";
import { GOOGLE_USERNAME_MAX_ATTEMPTS, USERS_LIST_VERSION_KEY } from "../constants";
import { isGoogleSsoAccount, isUniqueViolation, normalizeEmail } from "../utils/auth.utils";
import { getStableProxyFileUrl } from "../utils/s3";
import { FREE_CREDIT_USD, TRIAL_MESSAGE_LIMIT } from "../config";
import { DAY_MS, LIVE_SUBSCRIPTION_STATUSES, maxPlanTrialDays } from "../constants/plan-trial.constants";
import { inviteTrialRunning } from "../constants/lawyer-invite.constants";

// Shared by findById/updateProfile/setDeletionRequested below — the frontend replaces its
// entire cached /me response with whatever any of these return, so all three must expose the
// same shape (see setDeletionRequested's note). `password`, `avatar`, `googleRefreshToken` and
// `gmailRefreshToken` are selected only to derive `hasPassword`, `avatarUrl`,
// `googleCalendarConnected` and `gmailConnected` in toPublicUser and are never included in what's
// returned.
const PUBLIC_USER_SELECT = {
  id: true,
  username: true,
  termsVersion: true,
  termsAcceptedAt: true,
  privacyNoticeVersion: true,
  privacyNoticeShownAt: true,
  tenant: { select: { code: true } },
  email: true,
  name: true,
  role: true,
  isEmailVerified: true,
  approvalStatus: true,
  denialReason: true,
  onboardingCompleted: true,
  setupCompletedAt: true,
  soloChosenAt: true,
  provider: true,
  avatarId: true,
  lastLoginAt: true,
  createdAt: true,
  updatedAt: true,
  deletionRequestedAt: true,
  freeCreditUsd: true,
  trialExpiresAt: true,
  trialMessagesUsed: true,
  previewOnly: true,
  // Only to derive `invited` (an admin invited this lawyer, LawyerInviteSvc).
  lawyerInvite: { select: { id: true } },
  password: true,
  avatar: { select: { s3Key: true } },
  googleRefreshToken: true,
  gmailRefreshToken: true,
  gmailEmail: true,
} as const;

/** `hasPassword` means "can sign in with a password" — always false for a Google SSO account,
 * even one holding a password an older build let it set through the reset flow. */
/** `avatarUrl` is a same-origin /files/<token> URL (stable for an hour — see
 * getStableProxyFileUrl), or null when there's no avatar and the app shows initials.
 * `googleCalendarConnected` and `gmailConnected` only report that a refresh token is stored; the
 * tokens never leave. `gmailEmail` is the connected mailbox, which may differ from the sign-in email.
 * `invited`: an admin invited this lawyer (LawyerInviteSvc) — the app skips the solo-or-firm choice. */
function toPublicUser<
  T extends {
    password: string | null;
    provider: string | null;
    avatar?: { s3Key: string | null } | null;
    googleRefreshToken?: string | null;
    gmailRefreshToken?: string | null;
    trialExpiresAt?: Date | null;
    trialMessagesUsed?: number;
    lawyerInvite?: { id: string } | null;
  },
>(user: T): Omit<T, "password" | "avatar" | "googleRefreshToken" | "gmailRefreshToken" | "lawyerInvite"> & {
  hasPassword: boolean;
  avatarUrl: string | null;
  googleCalendarConnected: boolean;
  gmailConnected: boolean;
  trialMessagesLeft: number | null;
  invited: boolean;
} {
  const { password, avatar, googleRefreshToken, gmailRefreshToken, lawyerInvite, ...rest } = user;
  return {
    ...rest,
    invited: !!lawyerInvite,
    hasPassword: password !== null && !isGoogleSsoAccount(user),
    avatarUrl: avatar?.s3Key ? getStableProxyFileUrl(avatar.s3Key) : null,
    googleCalendarConnected: !!googleRefreshToken,
    gmailConnected: !!gmailRefreshToken,
    // Only a trial guest has one: what is left of their TRIAL_MESSAGE_LIMIT, so the app never has
    // to know the limit itself.
    trialMessagesLeft: user.trialExpiresAt ? Math.max(0, TRIAL_MESSAGE_LIMIT - (user.trialMessagesUsed ?? 0)) : null,
  };
}

/** Reset tokens only ever apply to accounts that sign in with a password — a token emailed to a
 * Google SSO account before forgotPassword stopped issuing them must not set a password now.
 * Spelled as an OR: `provider: { not: "google" }` alone compiles to `provider <> 'google'`,
 * which is NULL (so no match) for password signups, whose provider is null. */
const PASSWORD_ACCOUNT_WHERE: Prisma.UserWhereInput = {
  OR: [{ provider: null }, { provider: { not: "google" } }],
};

/** AdminSvc.listUsers caches each page under the current USERS_LIST_VERSION_KEY; bumping it
 * orphans every cached page at once. Every write below that adds/removes a user row, or changes
 * a column listUsers selects, passes its result through here, so the admin list reflects a
 * signup, login, verification or approval immediately rather than after USERS_LIST_CACHE_TTL_S.
 * Writes to columns the list doesn't show (tokens, OTP codes, sessions) deliberately skip it.
 * Best-effort: redis.incr never throws, so Redis being down can't fail the write itself. */
async function bustUsersList<T>(result: T): Promise<T> {
  await redis.incr(USERS_LIST_VERSION_KEY);
  return result;
}

export default class AuthRepo {
  /** `termsVersion` is set only when the caller actually received a Terms acceptance with the
   * request — it's stamped together with `termsAcceptedAt`, never one without the other. */
  static async createUser(data: {
    username: string;
    email: string;
    password: string;
    name: string;
    role: Role;
    tenantId?: string | null;
    paymentPlanId?: string | null;
    termsVersion?: string | null;
    privacyNoticeVersion?: string | null;
    /** Verify before plan (PlanGateSvc): a UK lawyer's sign-up. */
    verifyBeforePlan?: boolean;
    /** Set only when the request carried the 18+ confirmation; stamped with ageConfirmedAt. */
    ageConfirmationVersion?: string | null;
  }) {
    return bustUsersList(
      await prisma.user.create({
        data: {
          username: data.username,
          email: normalizeEmail(data.email),
          password: data.password,
          name: data.name,
          role: data.role,
          tenantId: data.tenantId,
          paymentPlanId: data.paymentPlanId,
          ...(data.privacyNoticeVersion && { privacyNoticeVersion: data.privacyNoticeVersion, privacyNoticeShownAt: new Date() }),
          verifyBeforePlan: data.verifyBeforePlan ?? false,
          freeCreditUsd: FREE_CREDIT_USD,
          ...(data.termsVersion ? { termsAcceptedAt: new Date(), termsVersion: data.termsVersion } : {}),
          ...(data.ageConfirmationVersion ? { ageConfirmedAt: new Date(), ageConfirmationVersion: data.ageConfirmationVersion } : {}),
        },
      })
    );
  }

  /** A trial guest (see TrialSvc): no password, a placeholder address nobody can receive mail at,
   * and already verified and approved, since there is no inbox to verify and no admin to wait for.
   * Always a LAWYER: the trial runs in ilovelawyer-app. */
  static async createTrialUser(data: { id: string; username: string; email: string; tenantId: string; paymentPlanId: string | null; trialExpiresAt: Date }) {
    return bustUsersList(
      await prisma.user.create({
        data: { ...data, name: "Guest", role: "LAWYER", isEmailVerified: true, approvalStatus: "ACTIVE", onboardingCompleted: true, setupCompletedAt: new Date(), soloChosenAt: new Date() },
      }),
    );
  }

  /** An invited-lawyer-preview guest (CaseLawyerInviteSvc.startPreview): same shape as a trial
   * guest — no password, a placeholder address, already verified/approved/onboarded — plus
   * `previewOnly: true`, the read-only gate the deny-writes middleware checks. `trialExpiresAt`
   * is reused rather than a dedicated field: it buys blockTrialWrites as a second enforcement
   * layer and TrialGuestPurgeQueue's cleanup of an abandoned preview for free (set to the
   * invite's own expiry here, not a fixed trial duration). */
  static async createPreviewGuest(data: { id: string; username: string; email: string; tenantId: string; paymentPlanId: string | null; trialExpiresAt: Date }) {
    return bustUsersList(
      await prisma.user.create({
        data: {
          ...data,
          name: "Guest",
          role: "LAWYER",
          previewOnly: true,
          isEmailVerified: true,
          approvalStatus: "ACTIVE",
          onboardingCompleted: true,
          setupCompletedAt: new Date(),
          soloChosenAt: new Date(),
        },
      }),
    );
  }

  /** Whether this account is a preview guest, or a signed-up-but-unverified lawyer who came
   * through an invited-lawyer-preview, until verification clears it (User.previewOnly). */
  static async isPreviewOnly(userId: string): Promise<boolean> {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { previewOnly: true } });
    return user?.previewOnly ?? false;
  }

  /** Verification's own release of the previewOnly hold (invited-lawyer-preview, T11) — a no-op
   * write for every other account, since it's already false. */
  static async clearPreviewOnly(userId: string): Promise<void> {
    await prisma.user.update({ where: { id: userId }, data: { previewOnly: false } });
  }

  /** The account's free AI credit in USD (see User.freeCreditUsd), or null when it has none. Also
   * null while an invited lawyer's trial runs: their AI has no limit until it ends (docs/adr/0023). */
  static async findFreeCredit(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { freeCreditUsd: true, planTrialEndsAt: true, lawyerInvite: { select: { id: true } } },
    });
    if (!user || inviteTrialRunning(user)) return null;
    return user.freeCreditUsd ?? null;
  }

  /** Null for a real account, which is what makes this the one check for "is this a trial guest". */
  static async findTrialState(userId: string) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { trialExpiresAt: true, trialMessagesUsed: true } });
    return user?.trialExpiresAt ? { expiresAt: user.trialExpiresAt, messagesUsed: user.trialMessagesUsed } : null;
  }

  /** Spends one of the guest's answers, or reports none left. Conditional, so two simultaneous
   * sends can't both take the last one. */
  static async spendTrialMessage(userId: string, limit: number) {
    const { count } = await prisma.user.updateMany({
      where: { id: userId, trialExpiresAt: { not: null }, trialMessagesUsed: { lt: limit } },
      data: { trialMessagesUsed: { increment: 1 } },
    });
    return count === 1;
  }

  /** Includes the user's Tenant code/name — used to tell a duplicate-signup attempt whether
   * (and where) the existing account actually belongs (see AuthSvc.signup / loginWithGoogle).
   * Harmless extra field for every other caller (login, forgotPassword). Normalizes `email`
   * itself as well as every service doing so, so no future caller can reintroduce a
   * case-sensitive lookup by forgetting to. */
  static async findByEmail(email: string) {
    return prisma.user.findUnique({
      where: { email: normalizeEmail(email) },
      include: { tenant: { select: { code: true, name: true } } },
    });
  }

  /** The locale this user asked to be addressed in (User.preferredLanguage). Read per chat turn
   * by ChatSvc when Jev's language read is too uncertain to act on — see resolveReplyLanguage,
   * which defers to the person's own stated language rather than to a house default. */
  static async findPreferredLanguage(id: string): Promise<string | null> {
    const user = await prisma.user.findUnique({ where: { id }, select: { preferredLanguage: true } });
    return user?.preferredLanguage ?? null;
  }

  /** The site (tenant code) an account works on: its organization's, or for someone with none (a
   * solo lawyer, docs/adr/0022) the account's own. Null when neither is known. */
  static async findSiteCode(userId: string): Promise<string | null> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        tenant: { select: { code: true } },
        organizationMemberships: { select: { organization: { select: { tenant: { select: { code: true } } } } } },
      },
    });
    if (!user) return null;
    return user.organizationMemberships[0]?.organization.tenant.code ?? user.tenant?.code ?? null;
  }

  static async findById(id: string) {
    const user = await prisma.user.findUnique({ where: { id }, select: PUBLIC_USER_SELECT });
    return user ? toPublicUser(user) : null;
  }

  /** Unlike findById, includes the actual password hash — used only for verifying the current
   * password in UsersSvc.changePassword. Never expose this result directly to a client. */
  static async findByIdWithPasswordHash(id: string) {
    return prisma.user.findUnique({ where: { id }, select: { id: true, password: true, provider: true } });
  }

  /** Clears mustChangePassword in the same write — every password update goes through
   * strongPassword validation now, so every caller of this satisfies the forced-update
   * gate as a side effect, whether or not that's what motivated the call. */
  static async updatePasswordAndClearMustChange(userId: string, hashedPassword: string) {
    return bustUsersList(
      await prisma.user.update({ where: { id: userId }, data: { password: hashedPassword, mustChangePassword: false } })
    );
  }

  static async updateLastLogin(userId: string) {
    return bustUsersList(await prisma.user.update({ where: { id: userId }, data: { lastLoginAt: new Date() } }));
  }

  /** Account setup after sign-up is done (or skipped). Idempotent: a second call keeps the first
   * date. No bustUsersList: AdminSvc.listUsers doesn't show it. */
  static async setSetupCompleted(userId: string) {
    await prisma.user.updateMany({ where: { id: userId, setupCompletedAt: null }, data: { setupCompletedAt: new Date() } });
  }

  /** The lawyer chose to work solo, with no organization (docs/adr/0022). Idempotent: a second
   * call keeps the first date. Busts the users list, which shows solo lawyers as such. */
  static async setSoloChosen(userId: string) {
    await bustUsersList(await prisma.user.updateMany({ where: { id: userId, soloChosenAt: null }, data: { soloChosenAt: new Date() } }));
    await AuthRepo.startPlanTrial(userId);
  }

  /** Starts a solo lawyer's free trial of their tier for the site-configured duration, once: when the account is
   * both approved and solo, whichever happens last — so a UK lawyer waiting on approval doesn't
   * spend trial days in the queue. Never for a trial guest, a firm lawyer, a lawyer already paying,
   * or one whose trial already started (a re-approval doesn't restart it). A lawyer held by verify
   * before plan gets theirs only when they choose it on the plan step (PlanGateSvc.startWithoutPaying
   * passes `chosenAfterVerification`), under the same guards, which also records the choice.
   * Conditional, so two requests at once start it once. Returns whether it started. `days` replaces
   * the site's length: an admin's invite carries its own (LawyerInviteSvc). */
  static async startPlanTrial(
    userId: string,
    now: Date = new Date(),
    { chosenAfterVerification = false, days }: { chosenAfterVerification?: boolean; days?: number } = {},
  ): Promise<boolean> {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { tenant: { select: { id: true, planTrialDays: true } } } });
    if (!user?.tenant) return false;
    const tenantId = user.tenant.id;
    const planTrialDays = days ?? user.tenant.planTrialDays;
    if (planTrialDays > maxPlanTrialDays(now)) throw new Error("The configured trial end exceeds the supported calendar range");
    const { count } = await prisma.user.updateMany({
      where: {
        id: userId,
        role: "LAWYER",
        verifyBeforePlan: chosenAfterVerification,
        tenantId,
        approvalStatus: "ACTIVE",
        soloChosenAt: { not: null },
        trialExpiresAt: null,
        planTrialEndsAt: null,
        paymentPlanSubscriptions: { none: { status: { in: LIVE_SUBSCRIPTION_STATUSES } } },
      },
      data: {
        planTrialEndsAt: new Date(now.getTime() + planTrialDays * DAY_MS),
        ...(chosenAfterVerification ? { planChosenAt: now } : {}),
      },
    });
    return count > 0;
  }

  /** Whether the account has a live paid subscription (LIVE_SUBSCRIPTION_STATUSES): a chosen plan
   * for the plan gate (PlanGateSvc), and what keeps an ended trial unlocked (AccountLimitsSvc). */
  static async hasLiveSubscription(userId: string, db: typeof prisma = prisma): Promise<boolean> {
    return !!(await db.paymentPlanSubscription.findFirst({ where: { userId, status: { in: LIVE_SUBSCRIPTION_STATUSES } }, select: { id: true } }));
  }

  /** No bustUsersList: onboardingCompleted isn't a column AdminSvc.listUsers shows. */
  static async setOnboardingCompleted(userId: string) {
    return prisma.user.update({ where: { id: userId }, data: { onboardingCompleted: true } });
  }

  static async findByUsername(username: string) {
    return prisma.user.findUnique({ where: { username } });
  }

  static async updateProfile(userId: string, data: { name?: string; username?: string }) {
    const user = await prisma.user.update({ where: { id: userId }, data, select: PUBLIC_USER_SELECT });
    return bustUsersList(toPublicUser(user));
  }

  static async deleteUser(userId: string) {
    return bustUsersList(await purgeAccount(userId));
  }

  /** Marks (or, given `null`, unmarks) a user for self-service deletion — see
   * ACCOUNT_DELETION_GRACE_PERIOD_DAYS and AccountDeletionQueue. Selects the same full shape as
   * findById/updateProfile (not just the touched field) since the frontend replaces its cached
   * /me response with whatever this returns — a partial object here would blank out fields like
   * approvalStatus and incorrectly bounce an ACTIVE user to the pending-approval screen. */
  static async setDeletionRequested(userId: string, requestedAt: Date | null) {
    const user = await prisma.user.update({
      where: { id: userId },
      data: { deletionRequestedAt: requestedAt },
      select: PUBLIC_USER_SELECT,
    });
    return toPublicUser(user);
  }

  /** Signing in cancels a scheduled deletion (AccountDeletionSvc.restoreOnSignIn). Conditional,
   * so of two simultaneous sign-ins only one sees `true` and sends the "restored" email. */
  static async clearDeletionRequestIfSet(userId: string): Promise<boolean> {
    const { count } = await prisma.user.updateMany({
      where: { id: userId, deletionRequestedAt: { not: null } },
      data: { deletionRequestedAt: null },
    });
    return count === 1;
  }

  /** Users whose grace period has fully elapsed as of `cutoff` (i.e. `now - gracePeriod`) —
   * candidates for AccountDeletionQueue to hard-delete. Paged by id like
   * ChatRepo.findConsultationsDueForDeletion. */
  static async findDueForHardDeletion(cutoff: Date, opts: { afterId?: string; take?: number } = {}) {
    return prisma.user.findMany({
      where: { deletionRequestedAt: { lte: cutoff }, ...(opts.afterId && { id: { gt: opts.afterId } }) },
      select: { id: true, email: true, name: true },
      orderBy: { id: "asc" },
      ...(opts.take && { take: opts.take }),
    });
  }

  static async findDeletionRequestedAt(userId: string): Promise<Date | null> {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { deletionRequestedAt: true } });
    return user?.deletionRequestedAt ?? null;
  }

  /** AccountDeletionQueue's final delete — only while the request is still due, so a user who
   * signed in a moment ago (clearing deletionRequestedAt) is never removed. */
  static async deleteUserIfDeletionDue(userId: string, cutoff: Date): Promise<boolean> {
    const deleted = await purgeAccount(userId, cutoff);
    return deleted ? bustUsersList(true) : false;
  }

  /** Self-service "use a different email" cleanup (AuthSvc.cancelSignup) — scoped narrowly so
   * it can only ever remove a signup that's still genuinely in limbo, never a real account: an
   * email that's been verified, or a row an admin has since approved/denied, doesn't match and
   * is left untouched. `deleteMany` (not `delete`) so a no-match is a silent no-op rather than
   * a thrown "record not found". */
  static async deleteUnverifiedPendingUser(email: string) {
    const result = await prisma.user.deleteMany({
      where: { email: normalizeEmail(email), isEmailVerified: false, approvalStatus: "PENDING" },
    });
    return result.count > 0 ? bustUsersList(result) : result;
  }

  static async findByRefreshToken(refreshToken: string) {
    return prisma.session.findUnique({ where: { refreshToken } });
  }

  static async rotateNativeSession(previous: string, next: string, expiresAt: Date): Promise<boolean> {
    const result = await prisma.session.updateMany({
      where: { refreshToken: previous, expiresAt: { gt: new Date() } }, data: { refreshToken: next, expiresAt },
    });
    return result.count === 1;
  }

  static async createSession(userId: string, refreshToken: string, expiresAt: Date) {
    return prisma.session.create({ data: { userId, refreshToken, expiresAt } });
  }

  static async deleteByRefreshToken(refreshToken: string) {
    return prisma.session.deleteMany({ where: { refreshToken } });
  }

  static async deleteSessionsByUserId(userId: string) {
    return prisma.session.deleteMany({ where: { userId } });
  }

  static async findByGoogleId(googleId: string) {
    return prisma.user.findUnique({ where: { googleId } });
  }

  /** Creates a first-time Google user. The username is claimed by trying the insert and
   * retrying on a `username` collision (P2002) with a fresh numeric suffix — a findUnique
   * pre-check isn't atomic with the insert, so two concurrent signups deriving the same base
   * (john@a.com / john@b.com) could both pass it. Any other P2002 (`googleId`, `email`) is a
   * race on the identity itself and is rethrown for AuthSvc.loginWithGoogle to resolve. */
  static async createGoogleUser(data: {
    email: string;
    googleId: string;
    name?: string;
    role: Role;
    tenantId?: string | null;
    termsVersion: string;
    privacyNoticeVersion?: string | null;
    /** Verify before plan (PlanGateSvc): a UK lawyer's sign-up. */
    verifyBeforePlan?: boolean;
    /** Set only when the request carried the 18+ confirmation; stamped with ageConfirmedAt. */
    ageConfirmationVersion?: string | null;
  }) {
    const email = normalizeEmail(data.email);
    const base = email.split("@")[0].replace(/[^a-zA-Z0-9_]/g, "").slice(0, 20) || "user";

    for (let attempt = 0; ; attempt++) {
      const username = attempt === 0 ? base : `${base}${Math.floor(Math.random() * 9000) + 1000}`;
      try {
        return bustUsersList(
          await prisma.user.create({
            data: {
              username,
              email,
              googleId: data.googleId,
              name: data.name,
              provider: "google",
              role: data.role,
              isEmailVerified: true,
              lastLoginAt: new Date(),
              tenantId: data.tenantId,
              termsAcceptedAt: new Date(),
              termsVersion: data.termsVersion,
              freeCreditUsd: FREE_CREDIT_USD,
              ...(data.privacyNoticeVersion && { privacyNoticeVersion: data.privacyNoticeVersion, privacyNoticeShownAt: new Date() }),
          verifyBeforePlan: data.verifyBeforePlan ?? false,
              ...(data.ageConfirmationVersion && { ageConfirmedAt: new Date(), ageConfirmationVersion: data.ageConfirmationVersion }),
            },
          })
        );
      } catch (err) {
        if (isUniqueViolation(err, "username") && attempt + 1 < GOOGLE_USERNAME_MAX_ATTEMPTS) continue;
        throw err;
      }
    }
  }

  /** Attaches a Google identity to an existing account (AuthSvc.linkGoogle). Conditional on
   * `googleId` still being null, re-evaluated atomically by Postgres at update time — so a
   * concurrent link can't overwrite one that just landed. Returns false when nothing was
   * linked: the row already has a Google identity, or this `googleId` belongs to another
   * account (P2002). No bustUsersList: googleId isn't a column AdminSvc.listUsers shows. */
  static async linkGoogleId(userId: string, googleId: string): Promise<boolean> {
    try {
      const result = await prisma.user.updateMany({ where: { id: userId, googleId: null }, data: { googleId } });
      return result.count > 0;
    } catch (err) {
      if (isUniqueViolation(err, "googleId")) return false;
      throw err;
    }
  }

  /** The stored (encrypted) Google Calendar refresh token and last access token — see
   * GoogleCalendarSvc, the only caller that decrypts them. */
  static async findGoogleCalendarTokens(userId: string) {
    return prisma.user.findUnique({
      where: { id: userId },
      select: { googleAccessToken: true, googleRefreshToken: true, googleCalendarSyncToken: true },
    });
  }

  /** Everyone with Google Calendar connected — GoogleCalendarSyncQueue polls each of them. */
  static async findGoogleCalendarUserIds(): Promise<string[]> {
    const rows = await prisma.user.findMany({ where: { googleRefreshToken: { not: null } }, select: { id: true } });
    return rows.map((r) => r.id);
  }

  /** Where the two-way sync left off; null makes the next poll take a fresh baseline. */
  static async setGoogleCalendarSyncToken(userId: string, syncToken: string | null) {
    return prisma.user.update({ where: { id: userId }, data: { googleCalendarSyncToken: syncToken } });
  }

  /** `encryptedRefreshToken` is omitted when Google didn't return a new one (a reconnect without
   * fresh consent) — the stored one is kept rather than overwritten with null. */
  static async setGoogleCalendarTokens(userId: string, data: { accessToken: string; encryptedRefreshToken?: string }) {
    return prisma.user.update({
      where: { id: userId },
      data: {
        googleAccessToken: data.accessToken,
        ...(data.encryptedRefreshToken ? { googleRefreshToken: data.encryptedRefreshToken } : {}),
        // Possibly a different Google account than before — start the pull from a fresh baseline.
        googleCalendarSyncToken: null,
      },
    });
  }

  static async updateGoogleAccessToken(userId: string, accessToken: string) {
    return prisma.user.update({ where: { id: userId }, data: { googleAccessToken: accessToken } });
  }

  static async clearGoogleCalendarTokens(userId: string) {
    return prisma.user.update({
      where: { id: userId },
      data: { googleAccessToken: null, googleRefreshToken: null, googleCalendarSyncToken: null },
    });
  }

  /** The stored (encrypted) Gmail refresh token and last access token. Kept apart from the
   * Calendar columns so disconnecting one never clears the other. GmailConnectionSvc is the only
   * caller that decrypts them. */
  static async findGmailTokens(userId: string) {
    return prisma.user.findUnique({
      where: { id: userId },
      select: { gmailAccessToken: true, gmailRefreshToken: true, gmailEmail: true },
    });
  }

  /** `encryptedRefreshToken` is omitted when Google didn't return a new one (a reconnect without
   * fresh consent); the stored one is kept rather than overwritten with null. */
  static async setGmailTokens(userId: string, data: { accessToken: string; encryptedRefreshToken?: string; email: string }) {
    return prisma.user.update({
      where: { id: userId },
      data: {
        gmailAccessToken: data.accessToken,
        ...(data.encryptedRefreshToken ? { gmailRefreshToken: data.encryptedRefreshToken } : {}),
        gmailEmail: data.email,
        gmailConnectedAt: new Date(),
      },
    });
  }

  static async updateGmailAccessToken(userId: string, accessToken: string) {
    return prisma.user.update({ where: { id: userId }, data: { gmailAccessToken: accessToken } });
  }

  static async clearGmailTokens(userId: string) {
    return prisma.user.update({
      where: { id: userId },
      data: { gmailAccessToken: null, gmailRefreshToken: null, gmailEmail: null, gmailConnectedAt: null },
    });
  }

  static async findAvatarFile(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { avatar: { select: { id: true, s3Key: true } } },
    });
    return user?.avatar ?? null;
  }

  /** Sets the avatar only while none is set — re-evaluated atomically by Postgres, so the
   * background Google-photo import can never overwrite a photo the user uploaded meanwhile.
   * No bustUsersList: the admin list doesn't show avatars. */
  static async setAvatarIfEmpty(userId: string, fileId: string): Promise<boolean> {
    const result = await prisma.user.updateMany({ where: { id: userId, avatarId: null }, data: { avatarId: fileId } });
    return result.count > 0;
  }

  /** Points the user at `fileId` (or null for initials) and returns the public user shape. */
  static async setAvatar(userId: string, fileId: string | null) {
    const user = await prisma.user.update({ where: { id: userId }, data: { avatarId: fileId }, select: PUBLIC_USER_SELECT });
    return toPublicUser(user);
  }

  static async setResetToken(userId: string, token: string, expiresAt: Date) {
    return prisma.user.update({ where: { id: userId }, data: { otpCode: token, otpExpiry: expiresAt } });
  }

  static async setEmailVerificationOtp(userId: string, code: string, expiresAt: Date) {
    return prisma.user.update({
      where: { id: userId },
      data: { emailVerificationOtp: code, emailVerificationOtpExpiry: expiresAt },
    });
  }

  static async consumeEmailVerificationOtp(email: string, code: string) {
    const user = await prisma.user.findFirst({
      where: { email: normalizeEmail(email), emailVerificationOtp: code, emailVerificationOtpExpiry: { gt: new Date() } },
    });
    if (!user) return null;

    // Re-evaluated atomically by Postgres at update time, same race-safety as consumeResetToken.
    const result = await prisma.user.updateMany({
      where: { id: user.id, emailVerificationOtp: code, emailVerificationOtpExpiry: { gt: new Date() } },
      data: { isEmailVerified: true, emailVerificationOtp: null, emailVerificationOtpExpiry: null },
    });

    return result.count > 0 ? bustUsersList(user) : null;
  }

  static async isResetTokenValid(token: string): Promise<boolean> {
    const user = await prisma.user.findFirst({
      where: { otpCode: token, otpExpiry: { gt: new Date() }, ...PASSWORD_ACCOUNT_WHERE },
      select: { id: true },
    });
    return !!user;
  }

  /** The account a still-valid reset token belongs to, without spending it — so the caller can
   * refuse the reset (e.g. the wrong app) before consumeResetToken changes anything. */
  static async findUserByResetToken(token: string) {
    return prisma.user.findFirst({
      where: { otpCode: token, otpExpiry: { gt: new Date() }, ...PASSWORD_ACCOUNT_WHERE },
      select: { id: true, role: true },
    });
  }

  static async consumeResetToken(token: string, hashedPassword: string): Promise<string | null> {
    const user = await prisma.user.findFirst({
      where: { otpCode: token, otpExpiry: { gt: new Date() }, ...PASSWORD_ACCOUNT_WHERE },
      select: { id: true },
    });
    if (!user) return null;

    // The WHERE clause here is re-evaluated atomically by Postgres at update time,
    // not at the time of the findFirst above — so concurrent requests racing on the
    // same token still only let one of them actually match and consume it.
    const result = await prisma.user.updateMany({
      where: { id: user.id, otpCode: token, otpExpiry: { gt: new Date() }, ...PASSWORD_ACCOUNT_WHERE },
      // Completing a reset via the emailed link is proof of ownership of that inbox,
      // so it also satisfies email verification — otherwise an unverified account that
      // resets its password would still be locked out of login by the isEmailVerified
      // check right after successfully resetting. resetPasswordSchema already enforces
      // the current strong-password policy, so this also satisfies mustChangePassword —
      // without clearing it here, a legacy user who resets via email would still hit the
      // forced-update wall on their next login despite already having a compliant password.
      data: { password: hashedPassword, otpCode: null, otpExpiry: null, isEmailVerified: true, mustChangePassword: false },
    });

    return result.count > 0 ? bustUsersList(user.id) : null;
  }

  static async setLoginLinkToken(userId: string, token: string, expiresAt: Date) {
    return prisma.user.update({ where: { id: userId }, data: { loginLinkToken: token, loginLinkTokenExpiry: expiresAt } });
  }

  /** The account's login link token while it's still usable (unused and unexpired), else null —
   * so a second email can carry the same link instead of replacing one not clicked yet. */
  static async findLiveLoginLinkToken(userId: string): Promise<string | null> {
    const user = await prisma.user.findFirst({
      where: { id: userId, loginLinkToken: { not: null }, loginLinkTokenExpiry: { gt: new Date() } },
      select: { loginLinkToken: true },
    });
    return user?.loginLinkToken ?? null;
  }

  /** Race-safe single-use consumption, same pattern as consumeResetToken: the WHERE clause on
   * the updateMany is re-evaluated atomically by Postgres at update time, so two concurrent
   * requests racing the same link only ever let one through. Also requires approvalStatus
   * still ACTIVE — a link emailed at approval time must not still work if the account was
   * blocked/denied again before it was clicked. */
  static async consumeLoginLinkToken(token: string): Promise<string | null> {
    const user = await prisma.user.findFirst({
      where: { loginLinkToken: token, loginLinkTokenExpiry: { gt: new Date() }, approvalStatus: "ACTIVE" },
      select: { id: true },
    });
    if (!user) return null;

    const result = await prisma.user.updateMany({
      where: { id: user.id, loginLinkToken: token, loginLinkTokenExpiry: { gt: new Date() }, approvalStatus: "ACTIVE" },
      data: { loginLinkToken: null, loginLinkTokenExpiry: null },
    });

    return result.count > 0 ? user.id : null;
  }

  static async setEmailVerificationCode(userId: string, code: string, expiresAt: Date) {
    return prisma.user.update({
      where: { id: userId },
      data: {
        emailVerificationCode: code,
        emailVerificationExpiry: expiresAt,
        emailVerificationAttempts: 0,
        emailVerificationLastSentAt: new Date(),
      },
    });
  }

  static async incrementEmailVerificationAttempts(userId: string): Promise<number> {
    const user = await prisma.user.update({
      where: { id: userId },
      data: { emailVerificationAttempts: { increment: 1 } },
      select: { emailVerificationAttempts: true },
    });
    return user.emailVerificationAttempts;
  }

  /** B3: a new sign-in code (its hash) replaces any earlier one, with the attempts reset. */
  static async setSignInCode(userId: string, hash: string, expiresAt: Date) {
    await prisma.user.update({ where: { id: userId }, data: { signInCodeHash: hash, signInCodeExpiry: expiresAt, signInCodeAttempts: 0, signInCodeSentAt: new Date() } });
  }

  /** B3: only the cooldown stamp, for a Google account sent a "use Google" note instead of a code. */
  static async markSignInCodeSent(userId: string) {
    await prisma.user.update({ where: { id: userId }, data: { signInCodeSentAt: new Date() } });
  }

  static async incrementSignInCodeAttempts(userId: string) {
    await prisma.user.update({ where: { id: userId }, data: { signInCodeAttempts: { increment: 1 } } });
  }

  /** B3: spent, or given up on after too many wrong tries. */
  static async clearSignInCode(userId: string) {
    await prisma.user.update({ where: { id: userId }, data: { signInCodeHash: null, signInCodeExpiry: null, signInCodeAttempts: 0 } });
  }

  static async invalidateEmailVerificationCode(userId: string) {
    return prisma.user.update({
      where: { id: userId },
      data: { emailVerificationCode: null, emailVerificationExpiry: null },
    });
  }

  /** For a write made outside this repository to a column AdminSvc.listUsers shows (a lawyer
   * invite's claim makes the account solo, LawyerInviteRepo.claim). */
  static async usersListChanged() {
    await bustUsersList(undefined);
  }

  static async markEmailVerified(userId: string) {
    return bustUsersList(
      await prisma.user.update({
        where: { id: userId },
        data: {
          isEmailVerified: true,
          emailVerificationCode: null,
          emailVerificationExpiry: null,
          emailVerificationAttempts: 0,
        },
      })
    );
  }

  static async listUsers(params: {
    page: number;
    limit: number;
    sortBy: "name" | "email" | "createdAt" | "lastLoginAt";
    sortDir: "asc" | "desc";
    q?: string;
    role?: "LAWYER" | "USER";
  }) {
    const { page, limit, sortBy, sortDir, q, role } = params;

    // Admins manage regular signups here, not other admin accounts: lawyers, clients, or both.
    const where: Prisma.UserWhereInput = {
      role: role ?? { not: "ADMIN" },
      ...tenantOwnership(),
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: "insensitive" } },
              { username: { contains: q, mode: "insensitive" } },
              { email: { contains: q, mode: "insensitive" } },
            ],
          }
        : {}),
    };

    const select = {
      id: true,
      name: true,
      username: true,
      email: true,
      role: true,
      tenant: { select: { name: true } },
      provider: true,
      isEmailVerified: true,
      approvalStatus: true,
      mustChangePassword: true,
      createdAt: true,
      lastLoginAt: true,
    } as const;

    const [data, total] = await prisma.$transaction([
      prisma.user.findMany({
        where,
        select,
        orderBy: { [sortBy]: sortDir },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.user.count({ where }),
    ]);

    return { data, total };
  }

  /** Accounts "Approve all pending" would take for a Tenant: regular users still PENDING whose
   * email is verified. Unverified ones are deliberately left alone so cancelSignup's
   * deleteUnverifiedPendingUser can still clean them up — they're auto-approved at verifyOtp
   * instead if the Tenant's switch is on. */
  private static approvablePendingWhere(tenantId: string): Prisma.UserWhereInput {
    return {
      tenantId, role: { not: "ADMIN" }, approvalStatus: "PENDING", isEmailVerified: true,
      ...(tenantOwnership().tenantId && { organizationMemberships: { none: { organization: { tenantId: { not: tenantId } } } } }),
    };
  }

  static async countApprovablePending(tenantId: string) {
    return prisma.user.count({ where: AuthRepo.approvablePendingWhere(tenantId) });
  }

  static async findApprovablePendingIds(tenantId: string) {
    const rows = await prisma.user.findMany({
      where: AuthRepo.approvablePendingWhere(tenantId),
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
    return rows.map((r) => r.id);
  }

  static async findTenantById(userId: string) {
    return prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, tenantId: true, paymentPlanId: true, tenant: { select: { code: true } } },
    });
  }

  /** `paymentPlanId` left undefined keeps the user's tier as it is. */
  static async setTenant(userId: string, tenantId: string, paymentPlanId?: string | null) {
    return bustUsersList(
      await prisma.user.update({
        where: { id: userId },
        data: { tenantId, paymentPlanId },
        select: { id: true, tenant: { select: { code: true, name: true } } },
      })
    );
  }

  static async setApprovalStatus(userId: string, status: ApprovalStatus, reason: string | null) {
    const user = await prisma.user.update({
      where: { id: userId },
      data: { approvalStatus: status, denialReason: status === "DENIED" ? reason : null },
      select: {
        id: true,
        name: true,
        username: true,
        email: true,
        role: true,
        provider: true,
        isEmailVerified: true,
        approvalStatus: true,
        denialReason: true,
        createdAt: true,
        lastLoginAt: true,
      },
    });
    if (status === "ACTIVE") await AuthRepo.startPlanTrial(userId);
    return bustUsersList(user);
  }
}

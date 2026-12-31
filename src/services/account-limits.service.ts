import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import HttpError from "../utils/http-error";
import { MAX_CASES_PER_ACCOUNT, CASE_SPEND_LIMIT_USD } from "../config";
import NotificationSvc from "./notification.service";
import AuthRepo from "../repositories/auth.repository";
import PlanGateSvc from "./plan-gate.service";
import { tierHoldsMicros } from "./tier-model-budget.service";
import { inviteTrialRunning } from "../constants/lawyer-invite.constants";

type DbClient = Prisma.TransactionClient | typeof prisma;

export interface AllowanceInfo {
  limited: boolean;
  locked: boolean;
  remainingUsd: number | null;
  consumedPct: number | null;
  thresholdUsd: number;
  trialEnded: boolean;
  trialEndsAt: Date | null;
  /** An invited lawyer's free trial: AI is unlimited until this moment (the trial's end), then their
   * plan's allowance applies, or the trial lock. Null otherwise. */
  unlimitedUntil: Date | null;
}

/** Two limits on a lawyer account: how many cases it may own (from the lawyer's PaymentPlan tier,
 * PaymentPlanSvc — per-tier, admin-configurable, replacing the old flat MAX_CASES_PER_ACCOUNT
 * off-switch for every tenant-scoped lawyer), and how much AI the account as a whole may use per
 * that same tier's includedAllowanceUsd, plus any self-serve top-up credit
 * (User.extraAiAllowanceUsd). Applies to LAWYER accounts only; staff and other roles are never
 * limited.
 *
 * A lawyer with no tier (User.paymentPlanId null — never subscribed, or canceled) is NOT treated
 * as unlimited: for a tenant-scoped lawyer, no tier means included allowance 0, so the account is
 * locked (read-only) exactly like hitting $0 — the same UX, no new state. Only a lawyer with no
 * tenant at all (a legacy/edge case) still falls back to the global CASE_SPEND_LIMIT_USD off-switch.
 *
 * A solo lawyer whose free trial is over (User.planTrialEndsAt, PlanTrialSvc) and who has no live
 * subscription is locked the same way, whatever is left of their allowance or top-up credit: they
 * read everything, but start no AI work and create no case until they subscribe (PLAN_TRIAL_ENDED).
 *
 * A lawyer an admin invited (LawyerInviteSvc) has no AI ceiling while the invite's free trial runs;
 * from its end, the rules above apply as for anyone.
 *
 * A UK lawyer held by verify before plan (PlanGateSvc) does none of these until their application
 * is verified (VERIFICATION_REQUIRED) and they've chosen a plan (PLAN_NOT_CHOSEN).
 *
 * The ceiling itself is still never stated as a fixed number in an error. The dollar amount *left*
 * and the percentage used, however, ARE shown to the lawyer (remainingAllowanceUsd/consumedPct on
 * the account — product decision, so a lawyer can see a top-up applied and isn't "being cheated"). */
export default class AccountLimitsSvc {
  /** Throws once a lawyer already owns their tier's case limit (active or archived). 0 = unlimited.
   * A lawyer already OVER the limit (grandfathered in from a tier backfill) gets a one-time notice
   * the first time they're turned back, but keeps every case they already have — this only ever
   * blocks creating one more. */
  /** Returns the case limit that applies (null when none does), so CaseSvc.create can count again
   * under a lock as it writes the case: two creates at once both pass this check. */
  static async assertCanCreateCase(userId: string, db: typeof prisma = prisma): Promise<number | null> {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { role: true, tenantId: true, caseLimitNotifiedAt: true, planTrialEndsAt: true, paymentPlan: { select: { caseLimit: true } } },
    });
    if (user?.role !== "LAWYER") return null;
    await PlanGateSvc.assertOpen(userId, db);
    if (await AccountLimitsSvc.planTrialOver(userId, user.planTrialEndsAt, db)) {
      throw new HttpError("Your free trial has ended. Choose a plan to create new cases.", 403, "PLAN_TRIAL_ENDED");
    }

    // No tier (no tenant, or canceled): the global MAX_CASES_PER_ACCOUNT fallback.
    const limit = user.paymentPlan?.caseLimit ?? MAX_CASES_PER_ACCOUNT;
    if (!limit) return null;

    const owned = await db.case.count({ where: { userId } });
    if (owned > limit && !user.caseLimitNotifiedAt) {
      await AccountLimitsSvc.notifyOverCaseLimit(userId, limit, owned, db);
    }
    if (owned >= limit) throw AccountLimitsSvc.caseLimitReached(limit);
    return limit;
  }

  static caseLimitReached(limit: number) {
    return new HttpError(`You can have up to ${limit} cases. Delete one to create another, or contact us if you need more.`, 403, "CASE_LIMIT_REACHED");
  }

  /** Throws when a lawyer can't take on another client request (the UK client hand-off) right now:
   * their free trial is over with no plan (PLAN_TRIAL_ENDED), or they've reached their tier's
   * clientRequestLimit for the calendar month (CLIENT_REQUEST_LIMIT_REACHED). What counts is what
   * they hold now (accepted, quoted, or confirmed and being charged) plus what they were engaged on
   * this month; a request given back, lapsed or declined doesn't. Called when they accept one, so
   * requests already taken on carry on. Non-lawyers are never limited. */
  static async assertCanTakeClientRequest(userId: string, db: typeof prisma = prisma, now: Date = new Date()) {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { role: true, tenant: { select: { code: true } }, planTrialEndsAt: true, paymentPlan: { select: { clientRequestLimit: true } } },
    });
    if (user?.role !== "LAWYER" || user.tenant?.code === "KR") return;
    await PlanGateSvc.assertOpen(userId, db);
    if (await AccountLimitsSvc.planTrialOver(userId, user.planTrialEndsAt, db, now)) {
      throw new HttpError("Your free trial has ended. Choose a plan to take on new clients.", 403, "PLAN_TRIAL_ENDED");
    }

    const limit = user.paymentPlan?.clientRequestLimit ?? 0;
    if (!limit) return;
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const taken = await db.clientRequestClaim.count({
      where: { lawyerId: userId, OR: [{ outcome: null }, { outcome: "ENGAGED", request: { engagedAt: { gte: monthStart } } }] },
    });
    if (taken >= limit) {
      throw new HttpError(
        `Your plan includes up to ${limit} client ${limit === 1 ? "case" : "cases"} a month. Move to a higher plan to take on more, or accept new ones next month.`,
        403,
        "CLIENT_REQUEST_LIMIT_REACHED",
        { limit },
      );
    }
  }

  /** One-time notice for a lawyer already over their (newly introduced or newly downgraded) tier's
   * case limit — never retroactive on their existing cases, only on creating more. Fenced by
   * User.caseLimitNotifiedAt so it fires exactly once per lawyer. */
  private static async notifyOverCaseLimit(userId: string, limit: number, owned: number, db: typeof prisma) {
    const notification = await db.notification.create({
      data: {
        userId,
        type: "SYSTEM",
        title: "Your case limit changed",
        message: `Your plan includes up to ${limit} cases, and you already have ${owned}. You can keep using every case you have — to create a new one, free one up or move to a higher plan.`,
      },
    });
    NotificationSvc.announce(notification);
    await db.user.update({ where: { id: userId }, data: { caseLimitNotifiedAt: new Date() } });
  }

  /** Throws once a lawyer's account has used its AI allowance, across every case. Spend is only
   * known after a call ends, so the request that crosses the line still finishes. */
  static async assertAccountHasBudget(userId: string, db: typeof prisma = prisma) {
    const { info, verifyBeforePlan } = await AccountLimitsSvc.loadAllowance(userId, db);
    // Only an account that can be held at all pays for the gate's own read (the planGate
    // middleware already refused a held lawyer's request; this is defence in depth).
    if (verifyBeforePlan) await PlanGateSvc.assertOpen(userId, db);
    if (info.trialEnded) {
      throw new HttpError("Your free trial has ended. You can still read everything. Choose a plan to keep going.", 403, "PLAN_TRIAL_ENDED");
    }
    if (info.locked) {
      throw new HttpError("Your account has reached its AI usage allowance. You can still read everything. Top up to keep going.", 403, "ACCOUNT_ALLOWANCE_REACHED");
    }
  }

  /** The dollar amount left before the account locks, and whether it already has — null when the
   * account isn't allowance-limited at all (not LAWYER-owned). `trialEnded`: locked because the
   * solo lawyer's free trial is over and they don't subscribe (`trialEndsAt` is when it ends or
   * ended, null with no trial). `remainingUsd`/`consumedPct` are
   * shown to the lawyer; the ceiling itself (`thresholdUsd`) is returned for internal callers only
   * (e.g. the top-up quote) and is never put in a user-facing response as a bare figure out of
   * context. */
  static async allowanceInfo(
    userId: string,
    db: typeof prisma = prisma,
  ): Promise<AllowanceInfo> {
    return (await AccountLimitsSvc.loadAllowance(userId, db)).info;
  }

  /** allowanceInfo, plus the account's verifyBeforePlan read in the same query, so
   * assertAccountHasBudget knows whether to check the plan gate without another lookup. */
  private static async loadAllowance(userId: string, db: typeof prisma): Promise<{ info: AllowanceInfo; verifyBeforePlan: boolean }> {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: {
        role: true,
        verifyBeforePlan: true,
        extraAiAllowanceUsd: true,
        tenantId: true,
        allowancePeriodStart: true,
        planTrialEndsAt: true,
        paymentPlan: { select: { includedAllowanceUsd: true, defaultAiModel: true } },
        lawyerInvite: { select: { id: true } },
      },
    });
    if (user?.role !== "LAWYER") {
      return { info: { limited: false, locked: false, remainingUsd: null, consumedPct: null, thresholdUsd: 0, trialEnded: false, trialEndsAt: null, unlimitedUntil: null }, verifyBeforePlan: false };
    }
    const verifyBeforePlan = !!user.verifyBeforePlan;
    const trial = { trialEnded: false, trialEndsAt: user.planTrialEndsAt ?? null, unlimitedUntil: null };
    if (await AccountLimitsSvc.planTrialOver(userId, user.planTrialEndsAt, db)) {
      return { info: { limited: true, locked: true, remainingUsd: 0, consumedPct: 100, thresholdUsd: 0, ...trial, trialEnded: true }, verifyBeforePlan };
    }
    // An admin's lawyer invitation (docs/adr/0023): no AI ceiling while its trial runs.
    if (inviteTrialRunning(user)) {
      return {
        info: { limited: false, locked: false, remainingUsd: null, consumedPct: null, thresholdUsd: 0, ...trial, unlimitedUntil: user.planTrialEndsAt },
        verifyBeforePlan,
      };
    }

    // A tenant-less lawyer (legacy/edge case) still honors the global off-switch: threshold 0
    // there really does mean "unlimited". A tenant-scoped lawyer with no tier (never subscribed,
    // or canceled) is NOT unlimited — included is 0, so a threshold of 0 (no tier and no top-up
    // credit left) means locked, matching the "cancellation -> read-only" product decision.
    const included = user.tenantId ? (user.paymentPlan?.includedAllowanceUsd ?? 0) : CASE_SPEND_LIMIT_USD;
    const threshold = included + user.extraAiAllowanceUsd;
    if (!threshold) {
      const info: AllowanceInfo = user.tenantId
        ? { limited: true, locked: true, remainingUsd: 0, consumedPct: 100, thresholdUsd: 0, ...trial }
        : { limited: false, locked: false, remainingUsd: null, consumedPct: null, thresholdUsd: 0, ...trial };
      return { info, verifyBeforePlan };
    }

    const { _sum } = await db.llmUsage.aggregate({
      where: { userId, chargedToUser: true, ...(user.allowancePeriodStart ? { createdAt: { gte: user.allowancePeriodStart } } : {}) },
      _sum: { estimatedCostUsd: true },
    });
    const reserved = user.paymentPlan?.defaultAiModel
      ? await tierHoldsMicros(db, userId, user.allowancePeriodStart)
      : 0;
    const spent = (_sum.estimatedCostUsd ?? 0) + reserved / 1_000_000;
    return {
      info: {
        limited: true,
        locked: spent >= threshold,
        remainingUsd: Math.max(0, threshold - spent),
        consumedPct: Math.min(100, Math.round((spent / threshold) * 1000) / 10),
        thresholdUsd: threshold,
        ...trial,
      },
      verifyBeforePlan,
    };
  }

  /** Whether a lawyer can still work only by subscribing: their free trial (`planTrialEndsAt`) is
   * over and no subscription is live. Asks about subscriptions only once a trial has ended. */
  static async planTrialOver(userId: string, planTrialEndsAt: Date | null, db: typeof prisma = prisma, now: Date = new Date()): Promise<boolean> {
    if (!planTrialEndsAt || planTrialEndsAt > now) return false;
    return !(await AuthRepo.hasLiveSubscription(userId, db));
  }

  /** planTrialOver for a lawyer by id alone (the top-up checkout). */
  static async planTrialOverFor(userId: string, db: typeof prisma = prisma): Promise<boolean> {
    const user = await db.user.findUnique({ where: { id: userId }, select: { planTrialEndsAt: true } });
    return AccountLimitsSvc.planTrialOver(userId, user?.planTrialEndsAt ?? null, db);
  }

  /** Starts a new allowance period on `paymentPlanId` (a paid subscription's first or next billing
   * period): spend is summed from `periodStart` on. Top-up credit the lawyer paid for carries over,
   * less whatever of it the ending period used — the tier's own allowance is spent first, so it's
   * never wiped by a renewal and never granted twice. Pass a transaction client to apply it
   * atomically with the subscription's own state change. */
  static async startAllowancePeriod(userId: string, paymentPlanId: string, periodStart: Date, db: DbClient = prisma) {
    const user = await db.user.findUniqueOrThrow({
      where: { id: userId },
      select: { extraAiAllowanceUsd: true, allowancePeriodStart: true, paymentPlan: { select: { includedAllowanceUsd: true } } },
    });
    const { _sum } = await db.llmUsage.aggregate({
      where: { userId, chargedToUser: true, ...(user.allowancePeriodStart ? { createdAt: { gte: user.allowancePeriodStart } } : {}) },
      _sum: { estimatedCostUsd: true },
    });
    const included = user.paymentPlan?.includedAllowanceUsd ?? 0;
    const extra = user.extraAiAllowanceUsd;
    const carriedExtra = Math.max(0, Math.min(extra, included + extra - (_sum.estimatedCostUsd ?? 0)));
    await db.user.update({ where: { id: userId }, data: { paymentPlanId, allowancePeriodStart: periodStart, extraAiAllowanceUsd: carriedExtra } });
  }

  /** Staff/top-up only: adds to one account's AI allowance. `db` accepts a transaction client so a
   * caller (e.g. AccountAiTopUpRepo.settle) can apply the increment atomically with its own state
   * change. */
  static async grantExtraAllowance(userId: string, usd: number, db: DbClient = prisma) {
    return db.user.update({ where: { id: userId }, data: { extraAiAllowanceUsd: { increment: usd } }, select: { id: true, email: true, extraAiAllowanceUsd: true } });
  }
}

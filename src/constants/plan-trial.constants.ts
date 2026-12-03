import type { PaymentPlanSubscriptionStatus } from "@prisma/client";

/** How long before the trial ends the "ends soon" email goes out (PlanTrialSweepQueue). */
export const PLAN_TRIAL_REMINDER_DAYS = 3;

/** Still paying (or being retried): a subscription that keeps the account open once its trial is
 * over. Same set as PaymentPlanSubscriptionRepo's, which imports AccountLimitsSvc, so it can't be
 * imported from there. */
export const LIVE_SUBSCRIPTION_STATUSES: PaymentPlanSubscriptionStatus[] = ["ACTIVE", "PAST_DUE"];

/** The lawyer app's page listing every tier, where the trial emails send the lawyer. */
export const PLANS_PAGE_PATH = "/homepage/plans";

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Keep trial expiries within the four-digit ISO calendar used by our API clients. */
export function maxPlanTrialDays(now = new Date()): number {
  return Math.floor((Date.UTC(9999, 11, 31, 23, 59, 59, 999) - now.getTime()) / DAY_MS);
}

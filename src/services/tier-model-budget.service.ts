import { modelPolicy } from "./ai-model-policy.service";
import { Prisma, type TierModelAction } from "@prisma/client";
import prisma from "../lib/prisma";
import { signTierClaim, type TierModelClaim } from "../lib/tier-model-claim";
import { requireTierModel, supportsLawyerTierModel, TIER_ACTION_LIMIT_MICROS, TIER_ACTION_TTL_SECONDS } from "../constants/tier-model.constants";
import { LIVE_SUBSCRIPTION_STATUSES } from "../constants/plan-trial.constants";
import { isBedrockModel, isDeepSeekModel } from "../constants/ai-model-policy.constants";
import { isTenantCode } from "../types/tenant-code";
import HttpError from "../utils/http-error";
import { inviteTrialRunning } from "../constants/lawyer-invite.constants";

type Tx = Prisma.TransactionClient;
export interface TierActionInput {
  userId: string;
  tenantCode?: string;
  actionId: string;
  feature: string;
  caseId?: string | null;
  consultationId?: string | null;
  organizationId?: string | null;
}
interface Authorization { callId: string; model: string; inputTokens: number; maxOutputTokens: number }
interface Settlement { callId: string; model: string; providerModel?: string; inputTokens: number; cachedInputTokens: number; outputTokens: number }
const insufficient = () => new HttpError("Insufficient AI budget for this action", 402, "TIER_AI_BUDGET_EXHAUSTED");

function context(action: TierModelAction) {
  if (!isTenantCode(action.tenant)) throw new HttpError("Invalid market for tier routing", 409);
  const header = signTierClaim({
    v: 1, tenant: action.tenant, planId: action.planId, actionId: action.id, model: action.model,
    feature: action.feature, exp: Math.floor(action.expiresAt.getTime() / 1000),
  });
  return { actionId: action.id, model: action.model, tenant: action.tenant, header };
}

async function lockAction(tx: Tx, claim: TierModelClaim) {
  // Take locks in the same user -> action order as open(). Without this, two
  // READ COMMITTED statements in open() can observe different spend/hold snapshots.
  await tx.$queryRaw`SELECT id FROM "User" WHERE id=(SELECT "userId" FROM "TierModelAction" WHERE id=${claim.actionId}) FOR UPDATE`;
  const [action] = await tx.$queryRaw<TierModelAction[]>`SELECT * FROM "TierModelAction" WHERE id=${claim.actionId} FOR UPDATE`;
  if (!action || action.tenant !== claim.tenant || action.planId !== claim.planId || action.model !== claim.model ||
      action.feature !== claim.feature || Math.floor(action.expiresAt.getTime() / 1000) !== claim.exp)
    throw new HttpError("Unknown tier routing action", 403);
  return action;
}

/** Only the unspent part of a hold is subtracted: authorized calls already have a provisional usage row. */
export async function tierHoldsMicros(tx: Tx, userId: string, periodStart: Date | null) {
  const [row] = await tx.$queryRaw<{ held: bigint }[]>`
    SELECT COALESCE(SUM(GREATEST(0, a."budgetMicros" - COALESCE(c.used,0))),0)::bigint AS held
    FROM "TierModelAction" a LEFT JOIN LATERAL (
      SELECT SUM(COALESCE("settledMicros","reservedMicros")) AS used FROM "TierModelCall" WHERE "actionId"=a.id
    ) c ON true WHERE a."userId"=${userId} AND a."closedAt" IS NULL AND a."expiresAt">CURRENT_TIMESTAMP
      AND a."periodStart" IS NOT DISTINCT FROM ${periodStart}::timestamp`;
  return Number(row.held);
}

export default class TierModelBudgetSvc {
  static async open(input: TierActionInput) {
    // The overwhelmingly common inherited route has no reservation or user row lock.
    const hint = await prisma.user.findUnique({ where: { id: input.userId }, select: { paymentPlan: { select: { defaultAiModel: true } } } });
    if (!hint?.paymentPlan?.defaultAiModel && !await prisma.tierModelAction.findUnique({ where: { id: input.actionId }, select: { id: true } })) return null;
    return prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${input.userId} FOR UPDATE`;
      const existing = await tx.tierModelAction.findUnique({ where: { id: input.actionId } });
      const now = new Date();
      if (existing) {
        if (existing.userId !== input.userId || existing.feature !== input.feature ||
            (input.tenantCode && existing.tenant !== input.tenantCode) || existing.closedAt || existing.expiresAt <= now)
          throw new HttpError("Tier routing action is unavailable", 409);
        const savedPlan = await tx.paymentPlan.findUniqueOrThrow({ where: { id: existing.planId }, select: { code: true } });
        if (!supportsLawyerTierModel(existing.tenant, savedPlan.code)) return null;
        return context(existing);
      }
      const user = await tx.user.findUnique({ where: { id: input.userId }, select: {
        role: true, approvalStatus: true, tenantId: true, tenant: { select: { code: true } }, paymentPlan: true,
        planTrialEndsAt: true, allowancePeriodStart: true, extraAiAllowanceUsd: true, lawyerInvite: { select: { id: true } },
      } });
      const plan = user?.paymentPlan;
      if (!user || user.role !== "LAWYER" || !plan?.defaultAiModel) return null;
      const tenant = user.tenant?.code;
      if (!isTenantCode(tenant) || !user.tenantId || plan.tenantId !== user.tenantId || plan.planType !== "B2B_SUBSCRIPTION" ||
          (input.tenantCode && tenant !== input.tenantCode))
        throw new HttpError("Tier and workspace markets disagree", 403);
      if (user.approvalStatus !== "ACTIVE") throw new HttpError("Lawyer account is unavailable", 403);
      if (!supportsLawyerTierModel(tenant, plan.code)) return null;
      const subscription = await tx.paymentPlanSubscription.findFirst({ where: {
        userId: input.userId, paymentPlanId: plan.id, status: { in: LIVE_SUBSCRIPTION_STATUSES },
      }, select: { id: true } });
      const trial = user.planTrialEndsAt && user.planTrialEndsAt > now;
      // A legacy assigned plan can continue its existing persona path; only a valid paid/trial entitlement gets the pin.
      if (!subscription && !trial) {
        if (user.planTrialEndsAt) throw new HttpError("Your trial has ended. Choose a plan to use AI.", 403, "PLAN_TRIAL_ENDED");
        return null;
      }
      if (!(await modelPolicy(tenant)).lawyers.includes(plan.defaultAiModel)) return null;
      requireTierModel(tenant, plan.defaultAiModel);
      const usage = await tx.llmUsage.aggregate({ where: { userId: input.userId, chargedToUser: true,
        ...(user.allowancePeriodStart && { createdAt: { gte: user.allowancePeriodStart } }),
      }, _sum: { estimatedCostUsd: true } });
      const held = await tierHoldsMicros(tx, input.userId, user.allowancePeriodStart);
      // An invited lawyer's trial has no account ceiling: only the per-action cap below applies.
      const remaining = inviteTrialRunning(user, now)
        ? TIER_ACTION_LIMIT_MICROS
        : Math.floor((plan.includedAllowanceUsd + user.extraAiAllowanceUsd - (usage._sum.estimatedCostUsd ?? 0)) * 1e6) - held;
      if (remaining <= 0) throw insufficient();
      const action = await tx.tierModelAction.create({ data: {
        id: input.actionId, userId: input.userId, tenantId: user.tenantId, tenant, planId: plan.id, model: plan.defaultAiModel,
        feature: input.feature, caseId: input.caseId, consultationId: input.consultationId, organizationId: input.organizationId,
        periodStart: user.allowancePeriodStart, startedAt: now, expiresAt: new Date(now.getTime() + TIER_ACTION_TTL_SECONDS * 1000),
        budgetMicros: Math.min(remaining, TIER_ACTION_LIMIT_MICROS),
      } });
      return context(action);
    });
  }

  static async close(id: string) {
    await prisma.tierModelAction.updateMany({ where: { id, closedAt: null }, data: { closedAt: new Date() } });
  }

  static async authorize(claim: TierModelClaim, auth: Authorization) {
    return prisma.$transaction(async tx => {
      const action = await lockAction(tx, claim);
      if (action.closedAt || action.expiresAt <= new Date()) throw new HttpError("AI action expired", 409);
      if (auth.model !== action.model) throw new HttpError("Model differs from the action's selected model", 403);
      if (claim.tenant === "PH") {
        const plan = await tx.paymentPlan.findUniqueOrThrow({ where: { id: action.planId }, select: { code: true } });
        if (!supportsLawyerTierModel(claim.tenant, plan.code)) throw new HttpError("PH Student uses tenant routing", 403);
      }
      if (!(await modelPolicy(claim.tenant)).lawyers.includes(auth.model)) throw new HttpError("Model approval changed", 403);
      const price = requireTierModel(claim.tenant, auth.model);
      const prior = await tx.tierModelCall.findUnique({ where: { id: auth.callId } });
      if (prior) throw new HttpError("Provider attempt already authorized", 409);
      const [sum] = await tx.$queryRaw<{ used: bigint }[]>`
        SELECT COALESCE(SUM(COALESCE("settledMicros","reservedMicros")),0)::bigint AS used FROM "TierModelCall" WHERE "actionId"=${action.id}`;
      const remaining = action.budgetMicros - Number(sum.used);
      const outputBound = Math.min(auth.maxOutputTokens, Math.floor((remaining - auth.inputTokens * price.input) / price.output));
      if (outputBound < 1) throw insufficient();
      const reservedMicros = Math.ceil(auth.inputTokens * price.input + outputBound * price.output);
      await tx.tierModelCall.create({ data: { id: auth.callId, actionId: action.id, model: auth.model,
        inputBound: auth.inputTokens, outputBound, reservedMicros,
        inputRate: price.input, cachedInputRate: price.cachedInput ?? price.input, outputRate: price.output } });
      // Persist conservative spend before dispatch. A lost callback cannot turn a paid call into free usage.
      await tx.llmUsage.create({ data: {
        tierCallId: auth.callId, tierPlanId: action.planId, tierActionId: action.id, tenantId: action.tenantId,
        userId: action.userId, caseId: action.caseId, organizationId: action.organizationId, consultationId: action.consultationId,
        feature: action.feature, via: "chat-wonder", model: auth.model, provider: isDeepSeekModel(auth.model) ? "DEEPSEEK" : "OPENAI",
        source: "ESTIMATED", inputTokens: auth.inputTokens, outputTokens: outputBound, totalTokens: auth.inputTokens + outputBound,
        routingMode: "MANUAL", decisionSource: "tier", estimatedCostUsd: reservedMicros / 1e6, success: false, createdAt: action.startedAt,
      } });
      return { maxOutputTokens: outputBound };
    });
  }

  static async settle(claim: TierModelClaim, usage: Settlement) {
    return prisma.$transaction(async tx => {
      const action = await lockAction(tx, claim);
      const call = await tx.tierModelCall.findUnique({ where: { id: usage.callId } });
      if (!call || call.actionId !== action.id || call.model !== usage.model) throw new HttpError("Unknown authorized call", 409);
      const cached = usage.cachedInputTokens;
      if (cached > usage.inputTokens) throw new HttpError("Invalid cached input usage", 400);
      // A provider may account for more tokens than its authorized bound. Preserve its
      // reported spend and never debit the lawyer beyond the amount already reserved.
      const providerCostMicros = Math.ceil((usage.inputTokens - cached) * call.inputRate +
        cached * call.cachedInputRate + usage.outputTokens * call.outputRate);
      const costMicros = Math.min(providerCostMicros, call.reservedMicros);
      const reportedModel = usage.providerModel ?? usage.model;
      if (call.settledMicros !== null) {
        const recorded = await tx.llmUsage.findUniqueOrThrow({ where: { tierCallId: usage.callId } });
        if (recorded.inputTokens !== usage.inputTokens || recorded.cachedInputTokens !== cached ||
            recorded.outputTokens !== usage.outputTokens || recorded.model !== reportedModel)
          throw new HttpError("Conflicting provider usage on settled call", 409);
        return { costMicros: call.settledMicros };
      }
      await tx.tierModelCall.update({ where: { id: call.id }, data: { settledMicros: costMicros, providerCostMicros } });
      await tx.llmUsage.update({ where: { tierCallId: call.id }, data: { model: reportedModel,
        // Chat Wonder's Bedrock backup served it (OpenAI out of credits): the same model, billed by Bedrock.
        ...(isBedrockModel(reportedModel) ? { provider: "BEDROCK" as const } : {}), inputTokens: usage.inputTokens, cachedInputTokens: cached,
        outputTokens: usage.outputTokens, totalTokens: usage.inputTokens + usage.outputTokens, source: "REPORTED",
        estimatedCostUsd: costMicros / 1e6, success: usage.inputTokens + usage.outputTokens > 0 } });
      return { costMicros };
    });
  }
}

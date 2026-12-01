import Joi from "joi";
import prisma from "../lib/prisma";
import { type TenantCode } from "../types/tenant-code";
import HttpError from "../utils/http-error";
import { tierModelOptions } from "../constants/tier-model.constants";

export const OPENAI_MODELS = ["gpt-5.6-luna", "gpt-6-luna", "gpt-5.6-terra"];
const MODELS = [...OPENAI_MODELS, "deepseek-chat", "deepseek-reasoner"];
const KEY = "ai.approvedModels";
export type Audience = "clients" | "lawyers";
interface Policy { clients: string[]; lawyers: string[] }

export function validatePolicy(tenant: TenantCode, value: unknown): Policy {
  const models = Joi.array().items(Joi.string().valid(...(tenant === "KR" ? OPENAI_MODELS : MODELS)))
    .unique().has(Joi.valid("gpt-5.6-luna")).required();
  const result = Joi.object({ clients: models, lawyers: models }).required().validate(value, { convert: false });
  if (result.error) throw new HttpError(`Invalid model policy: ${result.error.message}`, 400);
  return result.value;
}

export async function modelPolicy(tenant: TenantCode) {
  const row = await prisma.tenantSetting.findFirst({ where: { tenant: { code: tenant }, key: KEY }, select: { value: true } });
  const defaults = { clients: OPENAI_MODELS, lawyers: OPENAI_MODELS };
  if (row) {
    try { return { tenant, ...validatePolicy(tenant, row.value) }; } catch (err) {
      if (!(err instanceof HttpError)) throw err;
    }
  }
  return { tenant, ...defaults };
}

export async function savePolicy(tenant: TenantCode, input: unknown, actorId: string) {
  const value = validatePolicy(tenant, input);
  const { id: tenantId } = await prisma.tenant.findUniqueOrThrow({ where: { code: tenant }, select: { id: true } });
  await prisma.$transaction(async tx => {
    await tx.tenantSetting.upsert({
      where: { tenantId_key: { tenantId, key: KEY } },
      create: { tenantId, key: KEY, value: { ...value }, updatedById: actorId },
      update: { value: { ...value }, updatedById: actorId },
    });
    await tx.securityAuditEvent.create({ data: {
      action: "admin.settings.ai_model_policy_changed", actorId, adminTenantCode: tenant, tenantCode: tenant,
      targetType: "tenant", targetId: tenant, payload: { ...value },
    } });
  });
  return { tenant, ...value };
}

export async function approvedTierOptions(tenant: TenantCode) {
  const { lawyers } = await modelPolicy(tenant);
  return tierModelOptions(tenant).filter(option => lawyers.includes(option.model));
}

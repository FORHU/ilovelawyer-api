import Joi from "joi";
import { Prisma } from "@prisma/client";
import { DEEPSEEK_MODELS, audiences, applyDeepSeekPolicy, newDeepSeekNotice, readDeepSeekNotices, type Audience, type DeepSeekNotice } from "../markets/ph/deepseek-notice";
import prisma from "../lib/prisma";
import { type TenantCode } from "../types/tenant-code";
import HttpError from "../utils/http-error";
import { tierModelOptions } from "../constants/tier-model.constants";
import PushSvc from "./push.service";
import { VIDEO_MODEL } from "../constants/video-analysis.constants";

export const OPENAI_MODELS = [
  "gpt-5.6-luna", "gpt-6-luna", "gpt-5.6-terra", "gpt-6.1-terra", "gpt-6-astra",
  "gpt-5.6-sol", "gpt-6-sol", "gpt-6.1-sol",
];
/** OpenAI models an admin may approve that are not approved by default (a tenant with no policy
 * row gets OPENAI_MODELS). gpt-6.3-astra is here for video analysis, which never reads this policy
 * (VIDEO_MODEL is a hard constant); listing it only lets an admin approve it for chat later. */
export const OPT_IN_OPENAI_MODELS = [VIDEO_MODEL];
const MODELS = [...OPENAI_MODELS, ...OPT_IN_OPENAI_MODELS, ...DEEPSEEK_MODELS];
const KEY = "ai.approvedModels";
export type { Audience };
interface Policy { clients: string[]; lawyers: string[] }

export function validatePolicy(tenant: TenantCode, value: unknown): Policy {
  const models = Joi.array().items(Joi.string().valid(...((tenant === "KR" || tenant === "UK") ? [...OPENAI_MODELS, ...OPT_IN_OPENAI_MODELS] : MODELS)))
    .unique().has(Joi.valid("gpt-5.6-luna")).required();
  const result = Joi.object({ clients: models, lawyers: models }).required().validate(value, { convert: false });
  if (result.error) throw new HttpError(`Invalid model policy: ${result.error.message}`, 400);
  return result.value;
}

function objectFields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export async function modelPolicy(tenant: TenantCode, db: Prisma.TransactionClient = prisma) {
  const row = await db.tenantSetting.findFirst({ where: { tenant: { code: tenant }, key: KEY }, select: { value: true } });
  const { deepSeekNotices, ...raw } = objectFields(row?.value);
  let lists: Policy = { clients: OPENAI_MODELS, lawyers: OPENAI_MODELS };
  try { lists = validatePolicy(tenant, raw); } catch (err) {
    if (!(err instanceof HttpError)) throw err;
  }
  const notices = tenant === "PH" ? readDeepSeekNotices(deepSeekNotices) : [];
  if (tenant === "PH") {
    for (const audience of audiences) {
      // Legacy approvals without publication evidence fail closed.
      lists[audience] = lists[audience].filter(model => !DEEPSEEK_MODELS.includes(model) ||
        notices.some(n => n.active && n.audience === audience && n.model === model && Date.parse(n.effectiveAfter) <= Date.now()));
    }
  }
  return { tenant, ...lists, deepSeekNotices: notices };
}

type StoredPolicy = Policy & { deepSeekNotices: DeepSeekNotice[] };
async function editPolicy(tenant: TenantCode, actorId: string, event: string,
  edit: (current: StoredPolicy) => StoredPolicy) {
  const saved = await savePolicyEdit(tenant, actorId, event, edit);
  // PH clients' phones check their AI provider notices again (the app's ClientNotices) instead of polling.
  if (tenant === "PH") void PushSvc.toTopic("PH", "ai");
  return saved;
}

function savePolicyEdit(tenant: TenantCode, actorId: string, event: string,
  edit: (current: StoredPolicy) => StoredPolicy) {
  return prisma.$transaction(async tx => {
    const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Tenant" WHERE code = ${tenant} FOR UPDATE`;
    if (!row) throw new HttpError("Unknown tenant", 404);
    const tenantId = row.id;
    const current = await modelPolicy(tenant, tx);
    const { clients, lawyers, deepSeekNotices } = edit(current);
    const value = { clients, lawyers, ...(tenant === "PH" ? { deepSeekNotices } : {}) };
    await tx.tenantSetting.upsert({
      where: { tenantId_key: { tenantId, key: KEY } },
      create: { tenantId, key: KEY, value: { ...value }, updatedById: actorId },
      update: { value: { ...value }, updatedById: actorId },
    });
    await tx.securityAuditEvent.create({ data: {
      action: "admin.settings.ai_model_policy_changed", actorId, adminTenantCode: tenant, tenantCode: tenant,
      targetType: "tenant", targetId: tenant, payload: { ...value, event,
        ...(tenant === "PH" ? { previousNotices: current.deepSeekNotices } : {}) },
    } });
    return { tenant, clients, lawyers, deepSeekNotices };
  });
}

export function savePolicy(tenant: TenantCode, input: unknown, actorId: string) {
  const { confirmActivation, noticePublishedAt, ...fields } = objectFields(input);
  const lists = validatePolicy(tenant, fields);
  return editPolicy(tenant, actorId, "save", current => ({
    ...lists, deepSeekNotices: tenant === "PH"
      ? applyDeepSeekPolicy(current, lists, current.deepSeekNotices, { confirmActivation, noticePublishedAt }, new Date()) : [],
  }));
}

export function publishNotice(tenant: TenantCode, actorId: string, input: unknown) {
  if (tenant !== "PH") throw new HttpError("This notice applies to PH", 400);
  return editPolicy(tenant, actorId, "publish_notice_contract_confirmed", current => {
    const notice = newDeepSeekNotice(input, new Date());
    if (current.deepSeekNotices.some(n => n.audience === notice.audience && n.model === notice.model))
      throw new HttpError("A notice already exists for this audience and model", 409);
    return { ...current, deepSeekNotices: [...current.deepSeekNotices, notice] };
  });
}

export function withdrawNotice(tenant: TenantCode, actorId: string, audience: string, model: string, publishedAt: unknown) {
  if (tenant !== "PH") throw new HttpError("This notice applies to PH", 400);
  return editPolicy(tenant, actorId, "withdraw_notice", current => {
    const notice = current.deepSeekNotices.find(n => n.audience === audience && n.model === model);
    if (!notice || notice.publishedAt !== publishedAt) throw new HttpError("The notice has changed", 409);
    return { ...current, [notice.audience]: current[notice.audience].filter(m => m !== model),
      deepSeekNotices: current.deepSeekNotices.filter(n => n !== notice) };
  });
}

export async function accountModelNotices(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, tenant: { select: { code: true } } } });
  if (user?.tenant?.code !== "PH" || !["USER", "LAWYER"].includes(user.role)) return { notices: [] };
  const audience = user.role === "USER" ? "clients" : "lawyers";
  const policy = await modelPolicy("PH");
  return { notices: policy.deepSeekNotices.filter(n => n.audience === audience) };
}

export async function approvedTierOptions(tenant: TenantCode) {
  const { lawyers } = await modelPolicy(tenant);
  return tierModelOptions(tenant).filter(option => lawyers.includes(option.model));
}

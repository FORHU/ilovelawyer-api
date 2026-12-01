import Joi from "joi";
import HttpError from "../../utils/http-error";

export const DEEPSEEK_MODELS = ["deepseek-chat", "deepseek-reasoner"];
export const audiences = ["clients", "lawyers"] as const;
export type Audience = typeof audiences[number];
export type ModelLists = Record<Audience, string[]>;
export type DeepSeekNotice = {
  audience: Audience;
  model: string;
  publishedAt: string;
  effectiveAfter: string;
  active: boolean;
};

const pair = { audience: Joi.string().valid(...audiences).required(), model: Joi.string().valid(...DEEPSEEK_MODELS).required() };
const instant = Joi.string().isoDate().required();
const noticesSchema = Joi.array().max(4).items(Joi.object({
  ...pair, publishedAt: instant, effectiveAfter: instant, active: Joi.boolean().required(),
})).unique((a, b) => a.audience === b.audience && a.model === b.model);

export function readDeepSeekNotices(value: unknown): DeepSeekNotice[] {
  const result = noticesSchema.validate(value, { convert: false });
  if (result.error || !result.value) return [];
  return (result.value as DeepSeekNotice[]).filter(n => Date.parse(n.effectiveAfter) > Date.parse(n.publishedAt));
}

export function newDeepSeekNotice(input: unknown, now: Date): DeepSeekNotice {
  const { value, error } = Joi.object({ ...pair,
    contractConfirmed: Joi.boolean().valid(true).required(), effectiveAfter: instant,
  }).required().validate(input, { convert: false });
  if (error) throw new HttpError(error.message, 400);
  if (Date.parse(value.effectiveAfter) <= now.getTime()) throw new HttpError("Select a future notice deadline", 400);
  return { audience: value.audience, model: value.model, publishedAt: now.toISOString(),
    effectiveAfter: new Date(value.effectiveAfter).toISOString(), active: false };
}

export function applyDeepSeekPolicy(
  previous: ModelLists, next: ModelLists, notices: DeepSeekNotice[],
  confirmation: { confirmActivation?: unknown; noticePublishedAt?: unknown }, now: Date,
): DeepSeekNotice[] {
  const updated = notices.map(n => ({ ...n }));
  for (const audience of audiences) {
    for (const model of next[audience].filter(m => DEEPSEEK_MODELS.includes(m) && !previous[audience].includes(m))) {
      const notice = updated.find(n => n.audience === audience && n.model === model);
      if (!notice || confirmation.confirmActivation !== true || notice.publishedAt !== confirmation.noticePublishedAt ||
          Date.parse(notice.effectiveAfter) > now.getTime()) {
        throw new HttpError("Publish advance notice and confirm activation after its deadline", 409);
      }
      notice.active = true;
    }
  }
  // Removing an active approval also withdraws its notice. Re-enabling requires a fresh notice.
  return updated.filter(n => !n.active || next[n.audience].includes(n.model));
}

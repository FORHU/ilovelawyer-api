import { LLM_PRICES } from "./llm-pricing.constants";
import { blocksDeepSeek, isDeepSeekModel } from "./ai-model-policy.constants";
import type { TenantCode } from "../types/tenant-code";
import HttpError from "../utils/http-error";

// Interactive legal models whose rate was confirmed in our pricing ledger.
// Missing or explicitly unconfirmed rates cannot be assigned to a paid tier.
const LEGAL_MODELS = [
  "gpt-5.6-terra", "gpt-6-luna", "gpt-6.1-terra", "gpt-6-astra", "gpt-5.6-sol", "gpt-6-sol", "gpt-6.1-sol",
  "deepseek-chat", "deepseek-reasoner",
];
export const TIER_ACTION_LIMIT_MICROS = 250_000;
export const TIER_ACTION_TTL_SECONDS = 900;

export function supportsLawyerTierModel(tenant: string, planCode: string) {
  return !(tenant === "PH" && planCode.trim().toLowerCase() === "student");
}

export function tierModelOptions(tenant: TenantCode) {
  return LEGAL_MODELS
    .filter(model => LLM_PRICES[model] && !(blocksDeepSeek("legal", tenant) && isDeepSeekModel(model)))
    .map(model => ({
      model,
      inputUsdPerMillion: LLM_PRICES[model].input,
      outputUsdPerMillion: LLM_PRICES[model].output,
    }));
}

export function requireTierModel(tenant: TenantCode, model: string) {
  if (!tierModelOptions(tenant).some(option => option.model === model))
    throw new HttpError("This model is unavailable for paid legal work in this tenant", 400, "TIER_MODEL_UNAVAILABLE");
  return LLM_PRICES[model];
}

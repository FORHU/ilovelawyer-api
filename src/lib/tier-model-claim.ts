import { createHmac, timingSafeEqual } from "node:crypto";
import { CHAT_WONDER_API_KEY } from "../config";
import { TIER_ACTION_TTL_SECONDS } from "../constants/tier-model.constants";
import { isTenantCode, type TenantCode } from "../types/tenant-code";
import HttpError from "../utils/http-error";

export interface TierModelClaim {
  v: 1;
  tenant: TenantCode;
  planId: string;
  model: string;
  actionId: string;
  feature: string;
  exp: number;
}

function signature(body: string) {
  if (!CHAT_WONDER_API_KEY) throw new HttpError("Tier routing is unavailable", 503);
  return createHmac("sha256", CHAT_WONDER_API_KEY).update(body).digest();
}

export function signTierClaim(claim: TierModelClaim) {
  const body = Buffer.from(JSON.stringify(claim)).toString("base64url");
  return `${body}.${signature(body).toString("hex")}`;
}

export function verifyTierClaim(header?: string, settle = false): TierModelClaim {
  const invalid = () => new HttpError("Invalid tier routing context", 403);
  if (!header || header.length > 2048) throw invalid();
  const match = /^([a-zA-Z0-9_-]+)\.([0-9a-f]{64})$/.exec(header);
  if (!match || !timingSafeEqual(signature(match[1]), Buffer.from(match[2], "hex"))) throw invalid();
  let claim: TierModelClaim;
  try { claim = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8")); }
  catch { throw invalid(); }
  const now = Math.floor(Date.now() / 1000);
  // Late metering may reconcile an already-dispatched call, never authorize a new one.
  if (!claim || claim.v !== 1 || !isTenantCode(claim.tenant) || !Number.isSafeInteger(claim.exp) ||
      claim.exp > now + TIER_ACTION_TTL_SECONDS || (!settle && claim.exp <= now) ||
      ![claim.actionId, claim.planId, claim.model, claim.feature].every(s => typeof s === "string" && s.length > 0))
    throw invalid();
  return claim;
}

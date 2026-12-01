import { createHmac } from "node:crypto";
import { CHAT_WONDER_API_KEY } from "../config";
import { getRequestContext } from "../lib/request-context";
import { isTenantCode, type TenantCode } from "../types/tenant-code";

/** ChatWonder accepts per-tenant model choices only for a site asserted by our server. */
export function routingTenantHeaders(site?: TenantCode, audience?: "clients" | "lawyers"): Record<string, string> {
  const tenant = getRequestContext()?.tenantCode() ?? site;
  if (!tenant || !isTenantCode(tenant) || !CHAT_WONDER_API_KEY) return {};
  const timestamp = Math.floor(Date.now() / 1000);
  const claims = audience ? `routing-v2:${tenant}:${audience}:${timestamp}` : `routing-v1:${tenant}:${timestamp}`;
  const signature = createHmac("sha256", CHAT_WONDER_API_KEY).update(claims).digest("hex");
  return { "x-routing-tenant": `${claims}:${signature}` };
}

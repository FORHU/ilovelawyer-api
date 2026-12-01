import { AsyncLocalStorage } from "node:async_hooks";
import type { TenantCode } from "../types/tenant-code";

/** Carries the validated site from the boundary into publishing transactions and ticket writers. */
export const supportTenant = new AsyncLocalStorage<TenantCode>();
export function ticketScope() {
  const tenantCode = supportTenant.getStore();
  return tenantCode ? { tenantCode } : {};
}

import { AsyncLocalStorage } from "async_hooks";
import type { TenantCode } from "../types/tenant-code";

export interface AdminTenant { id: string; code: TenantCode }
export const adminTenantContext = new AsyncLocalStorage<AdminTenant>();
export const getAdminTenant = () => adminTenantContext.getStore();

/** Legacy routes retain their own access rules; scoped routes always have an active tenant. */
export function tenantOwnership() {
  const tenant = getAdminTenant();
  return tenant ? { tenantId: tenant.id } : {};
}

export function tenantCases() {
  const t = getAdminTenant();
  return t ? { OR: [{ organization: { tenantId: t.id } }, { organizationId: null, user: { tenantId: t.id } }] } : {};
}

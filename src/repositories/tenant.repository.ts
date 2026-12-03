import { getAdminTenant } from "../context/admin-tenant";
import prisma from "../lib/prisma";
import { TenantCode } from "../types/tenant-code";

export default class TenantRepo {
  /** Returns null rather than throwing if a TenantCode has no seeded Tenant row yet, so
   * callers can degrade gracefully instead of failing signup/org-creation over a seed-data
   * gap. See docs/adr/0004-collapse-jurisdiction-into-tenant.md. */
  static async findIdByCode(code: TenantCode): Promise<string | null> {
    const tenant = await prisma.tenant.findUnique({ where: { code }, select: { id: true } });
    return tenant?.id ?? null;
  }

  static async findByCode(code: TenantCode) {
    return prisma.tenant.findUnique({ where: { code }, select: { id: true, code: true, name: true, planTrialDays: true } });
  }

  static async findById(id: string) {
    return prisma.tenant.findUnique({ where: { id }, select: { id: true, code: true, name: true } });
  }

  static async setPlanTrialDays(code: TenantCode, planTrialDays: number) {
    return prisma.tenant.update({ where: { code }, data: { planTrialDays } });
  }

  static async listAll() {
    const tenant = getAdminTenant();
    return prisma.tenant.findMany({ where: tenant && { id: tenant.id }, select: { id: true, code: true, name: true, planTrialDays: true }, orderBy: { code: "asc" } });
  }
}

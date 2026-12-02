import prisma from "../lib/prisma";
import { supportTenant } from "../lib/support-tenant";
import { Prisma, RoutingMode } from "@prisma/client";

export default class PersonaRoutingOverrideRepo {
  static listTenantSnapshot() {
    return prisma.tenantPersonaRoutingOverride.findMany({
      select: { tenantCode: true, persona: true, routingMode: true, manualPinnedModel: true, toolOverrides: true, reasoningEffort: true },
    });
  }

  static async listAll() {
    const tenantCode = supportTenant.getStore();
    if (tenantCode) return prisma.tenantPersonaRoutingOverride.findMany({ where: { tenantCode }, orderBy: { persona: "asc" } });
    return prisma.personaRoutingOverride.findMany({ orderBy: { persona: "asc" } });
  }

  static async find(persona: string) {
    const tenantCode = supportTenant.getStore();
    if (tenantCode) return prisma.tenantPersonaRoutingOverride.findUnique({ where: { tenantCode_persona: { tenantCode, persona } } });
    return prisma.personaRoutingOverride.findUnique({ where: { persona } });
  }

  /** Upsert: a persona's first override creates its row, a later one just updates it — there's
   * no separate "create" step for an admin to remember. */
  static async upsert(
    persona: string,
    data: { routingMode: RoutingMode; manualPinnedModel: string | null; toolOverrides: Prisma.InputJsonValue | null; reasoningEffort: string | null },
    updatedById: string | null,
  ) {
    const toolOverrides = data.toolOverrides === null ? Prisma.JsonNull : data.toolOverrides;
    const tenantCode = supportTenant.getStore();
    if (tenantCode) return prisma.tenantPersonaRoutingOverride.upsert({
      where: { tenantCode_persona: { tenantCode, persona } },
      create: { ...data, persona, tenantCode, updatedById, toolOverrides },
      update: { ...data, updatedById, toolOverrides },
    });
    return prisma.personaRoutingOverride.upsert({
      where: { persona },
      create: { persona, routingMode: data.routingMode, manualPinnedModel: data.manualPinnedModel, toolOverrides, reasoningEffort: data.reasoningEffort, updatedById },
      update: { routingMode: data.routingMode, manualPinnedModel: data.manualPinnedModel, toolOverrides, reasoningEffort: data.reasoningEffort, updatedById },
    });
  }
}

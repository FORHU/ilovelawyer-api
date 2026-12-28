import prisma from "../lib/prisma";
import SecurityAuditSvc from "./security-audit.service";
import logger from "../utils/logger";

export interface OrganizationAiSettingsView {
  /** Hide PH ID numbers (PhilSys, TIN, SSS, PhilHealth, Pag-IBIG) before text goes to an AI model. */
  maskPhIds: boolean;
  updatedAt: string | null;
}

const DEFAULTS = { maskPhIds: true };
// How long one instance trusts its copy of a firm's switch. A change made on this instance applies
// at once; another instance picks it up within this.
const CACHE_TTL_MS = 30_000;
const cache = new Map<string, { maskPhIds: boolean; at: number }>();

/** A firm's AI settings (feature 13 of the PH lawyer features plan). Owners and admins change
 * them on the Organization page (organization.route.ts). With no row, the defaults apply. */
export class OrganizationAiSettingsSvc {
  static async get(organizationId: string): Promise<OrganizationAiSettingsView> {
    const row = await prisma.organizationAiSettings.findUnique({ where: { organizationId } });
    return { maskPhIds: row?.maskPhIds ?? DEFAULTS.maskPhIds, updatedAt: row?.updatedAt.toISOString() ?? null };
  }

  static async update(organizationId: string, userId: string, input: { maskPhIds: boolean }): Promise<OrganizationAiSettingsView> {
    const before = await OrganizationAiSettingsSvc.get(organizationId);
    const row = await prisma.organizationAiSettings.upsert({
      where: { organizationId },
      create: { organizationId, maskPhIds: input.maskPhIds, updatedById: userId },
      update: { maskPhIds: input.maskPhIds, updatedById: userId },
    });
    cache.set(organizationId, { maskPhIds: row.maskPhIds, at: Date.now() });
    if (before.maskPhIds !== row.maskPhIds) {
      await SecurityAuditSvc.record({
        action: "org.ai_settings_updated",
        organizationId,
        targetType: "organization",
        targetId: organizationId,
        payload: { maskPhIds: row.maskPhIds },
      });
    }
    return { maskPhIds: row.maskPhIds, updatedAt: row.updatedAt.toISOString() };
  }

  /** Whether PH ID numbers are hidden for this firm's AI calls. A lawyer's own workspace (no firm)
   * always hides them. A failed lookup hides them too: the safe side. */
  static async phIdMasking(organizationId: string | null | undefined): Promise<boolean> {
    if (!organizationId) return true;
    const hit = cache.get(organizationId);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.maskPhIds;
    try {
      const row = await prisma.organizationAiSettings.findUnique({ where: { organizationId }, select: { maskPhIds: true } });
      const maskPhIds = row?.maskPhIds ?? DEFAULTS.maskPhIds;
      cache.set(organizationId, { maskPhIds, at: Date.now() });
      return maskPhIds;
    } catch (err) {
      logger.warn("Organization AI settings lookup failed, hiding PH ID numbers", { organizationId, err });
      return true;
    }
  }

  /** Tests only. */
  static clearCache(): void {
    cache.clear();
  }
}

export default OrganizationAiSettingsSvc;

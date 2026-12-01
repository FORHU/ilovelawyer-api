import type { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import { SUPPORT_DRAFT_ID } from "../constants/support-content.constants";
import { supportTenant } from "../lib/support-tenant";

function draftId() {
  const tenant = supportTenant.getStore();
  return tenant ? `tenant:${tenant}` : SUPPORT_DRAFT_ID;
}

export default class SupportContentRepo {
  static async findDraft() {
    return prisma.supportContentDraft.findUnique({ where: { id: draftId() } });
  }

  static async ensureDraft(content: Prisma.InputJsonValue, basedOnVersion: number | null, updatedById: string | null) {
    return prisma.supportContentDraft.upsert({
      where: { id: draftId() },
      create: { id: draftId(), content, basedOnVersion, updatedById },
      update: {},
    });
  }

  /** Saves the draft only if it still has the updatedAt the editor loaded. Returns false when it changed. */
  static async updateDraftIfUnchanged(expectedUpdatedAt: Date, content: Prisma.InputJsonValue, updatedById: string): Promise<boolean> {
    const { count } = await prisma.supportContentDraft.updateMany({
      where: { id: draftId(), updatedAt: expectedUpdatedAt },
      data: { content, updatedById },
    });
    return count === 1;
  }

  static async resetDraft(content: Prisma.InputJsonValue, basedOnVersion: number, updatedById: string | null, tx: Prisma.TransactionClient = prisma) {
    return tx.supportContentDraft.upsert({
      where: { id: draftId() },
      create: { id: draftId(), content, basedOnVersion, updatedById },
      update: { content, basedOnVersion, updatedById },
    });
  }

  /** Moves the draft to `content` only if it still has the updatedAt the publish read. Returns false when it changed. */
  static async resetDraftIfUnchanged(
    expectedUpdatedAt: Date,
    content: Prisma.InputJsonValue,
    basedOnVersion: number,
    updatedById: string | null,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<boolean> {
    const { count } = await tx.supportContentDraft.updateMany({
      where: { id: draftId(), updatedAt: expectedUpdatedAt },
      data: { content, basedOnVersion, updatedById },
    });
    return count === 1;
  }

  static async findLatestVersion(tx: Prisma.TransactionClient = prisma) {
    const tenantCode = supportTenant.getStore();
    if (tenantCode) return tx.tenantSupportContentVersion.findFirst({ where: { tenantCode }, orderBy: { version: "desc" } });
    return tx.supportContentVersion.findFirst({ orderBy: { version: "desc" } });
  }

  static async findVersion(version: number) {
    const tenantCode = supportTenant.getStore();
    if (tenantCode) return prisma.tenantSupportContentVersion.findUnique({ where: { tenantCode_version: { tenantCode, version } } });
    return prisma.supportContentVersion.findUnique({ where: { version } });
  }

  static async listVersions() {
    const tenantCode = supportTenant.getStore();
    if (tenantCode) return prisma.tenantSupportContentVersion.findMany({
      where: { tenantCode }, orderBy: { version: "desc" },
      select: { version: true, publishedAt: true, publishedById: true, rolledBackFromVersion: true },
    });
    return prisma.supportContentVersion.findMany({
      orderBy: { version: "desc" },
      select: { version: true, publishedAt: true, publishedById: true, rolledBackFromVersion: true },
    });
  }

  static async createVersion(
    data: { version: number; content: Prisma.InputJsonValue; publishedById: string | null; rolledBackFromVersion?: number },
    tx: Prisma.TransactionClient = prisma,
  ) {
    const tenantCode = supportTenant.getStore();
    if (tenantCode) return tx.tenantSupportContentVersion.create({ data: { ...data, tenantCode } });
    return tx.supportContentVersion.create({ data });
  }

  static async userNames(ids: string[]): Promise<Map<string, { id: string; name: string | null; email: string }>> {
    if (ids.length === 0) return new Map();
    const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true } });
    return new Map(users.map((u) => [u.id, u]));
  }
}

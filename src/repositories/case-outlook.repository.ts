import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import { ParsedCaseOutlook } from "../utils/case-outlook-parse";
import EngagementEvidenceSvc, { type EvidenceActor } from "../services/engagement-evidence.service";

// Append-only — there is deliberately no update or delete here (see the CaseOutlook schema comment).
export default class CaseOutlookRepo {
  static async insert(caseId: string, outlook: ParsedCaseOutlook, inputFingerprint: string | null = null,
    scoped?: { actor: EvidenceActor; grantIds: string[] }) {
    const write = (tx: Prisma.TransactionClient) => tx.caseOutlook.create({
      data: {
        caseId,
        band: outlook.band,
        confidence: outlook.confidence,
        rationale: outlook.rationale,
        drivers: outlook.drivers as unknown as Prisma.InputJsonValue,
        inputFingerprint,
        ...(scoped && { sharedSourceTracked: true, evidenceGrants: { create: scoped.grantIds.map(grantId => ({ grantId })) } }),
      },
    });
    if (!scoped) return write(prisma);
    return prisma.$transaction(async tx => {
      await EngagementEvidenceSvc.fenceOutlook(tx, caseId, scoped.actor, scoped.grantIds);
      return write(tx);
    });
  }

  static async latest(caseId: string) {
    return prisma.caseOutlook.findFirst({ where: { caseId, sharedSourceTracked: false }, orderBy: { createdAt: "desc" } });
  }

  /** Band + confidence only, newest first — enough for a history strip without shipping every rationale. */
  static async history(caseId: string, limit: number) {
    return prisma.caseOutlook.findMany({
      where: { caseId, sharedSourceTracked: false },
      orderBy: { createdAt: "desc" },
      take: limit,
      select: { id: true, band: true, confidence: true, createdAt: true },
    });
  }

  static async visible(caseId: string, actor: EvidenceActor, limit: number) {
    const where: Prisma.CaseOutlookWhereInput = { caseId, OR: [
      { sharedSourceTracked: false },
      { sharedSourceTracked: true, evidenceGrants: {
        some: {}, every: { grant: { withdrawnAt: null, recipientId: actor.userId, organizationId: actor.organizationId, tenantCode: actor.tenantCode } },
      } },
    ] };
    const query = (cursor?: string) => prisma.caseOutlook.findMany({
      where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 25,
      ...(cursor && { cursor: { id: cursor }, skip: 1 }),
      include: { evidenceGrants: { include: { grant: { include: {
        shares: { orderBy: { id: "asc" }, take: 1, select: { id: true, filename: true, contentType: true, createdAt: true } },
      } } } } },
    });
    const visible: Awaited<ReturnType<typeof query>> = [];
    let cursor: string | undefined;
    while (visible.length < limit) {
      const page = await query(cursor);
      for (const row of page) {
        const access = await Promise.all(row.evidenceGrants.map(({ grant }) =>
          EngagementEvidenceSvc.allowsGrant(grant, actor.userId).catch(() => false)));
        if (access.every(Boolean)) visible.push(row);
        if (visible.length === limit) return visible;
      }
      if (page.length < 25) break;
      cursor = page.at(-1)?.id;
    }
    return visible;
  }
}

import { GroundRole, Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import HttpError from "../utils/http-error";

export interface AiCitationGroundRow {
  citationCheckId: string;
  claimId: string;
  role: GroundRole;
  reason: string | null;
  jev?: Prisma.InputJsonValue;
  jevCheckedAt?: Date | null;
}

export default class CitationGroundRepo {
  static async list(caseId: string) {
    return prisma.citationGround.findMany({ where: { caseId }, orderBy: { createdAt: "asc" } });
  }

  static async find(id: string, caseId: string) {
    return prisma.citationGround.findFirst({ where: { id, caseId } });
  }

  static async createManual(caseId: string, data: { citationCheckId: string; claimId: string; role: GroundRole }) {
    return prisma.citationGround.create({ data: { caseId, source: "MANUAL", ...data } });
  }

  static async setJevCheck(id: string, check: Prisma.InputJsonValue) {
    return prisma.citationGround.update({ where: { id }, data: { jev: check, jevCheckedAt: new Date() } });
  }

  static async delete(id: string, caseId: string) {
    const result = await prisma.citationGround.deleteMany({ where: { id, caseId } });
    return result.count > 0;
  }

  /** One worker can consume the Korean mapping lock for this generation. */
  static async claimKoreanMapping(caseId: string, startedAt: Date): Promise<boolean> {
    const { count } = await prisma.aiGenerationJob.updateMany({
      where: { subjectId: caseId, kind: "citationGrounds", status: "IN_PROGRESS", startedAt, stage: null },
      data: { stage: "mapping" },
    });
    return count === 1;
  }

  /** Replaces every AI link with a fresh mapping run's. Manual links are untouched, and an AI link
   * for a pair the lawyer already linked by hand is skipped (skipDuplicates on the unique pair). */
  static async replaceAi(
    caseId: string,
    rows: AiCitationGroundRow[],
    inputs?: {
      startedAt: Date;
      claims: readonly { id: string; updatedAt: Date }[];
      citations: readonly { id: string; checkedAt: Date }[];
    },
  ) {
    await prisma.$transaction(async (tx) => {
      if (inputs) {
        const [job] = await tx.$queryRaw<{ startedAt: Date; status: string }[]>`
          SELECT "startedAt", status FROM "AiGenerationJob"
          WHERE "subjectId" = ${caseId} AND kind = 'citationGrounds'
          FOR UPDATE
        `;
        if (job?.status !== "IN_PROGRESS" || job.startedAt.getTime() !== inputs.startedAt.getTime()) {
          throw new HttpError("The citation mapping run was superseded.", 409);
        }
        const [claims, citations] = await Promise.all([
          tx.caseClaim.findMany({ where: { caseId }, select: { id: true, updatedAt: true } }),
          tx.citationCheck.findMany({ where: { caseId }, select: { id: true, checkedAt: true } }),
        ]);
        const versions = <T extends { id: string }>(records: readonly T[], timestamp: (record: T) => Date) =>
          records.map((record) => `${record.id}:${timestamp(record).getTime()}`).sort().join("|");
        if (versions(claims, (c) => c.updatedAt) !== versions(inputs.claims, (c) => c.updatedAt) ||
            versions(citations, (c) => c.checkedAt) !== versions(inputs.citations, (c) => c.checkedAt)) {
          throw new HttpError("The case's citations or claims changed while mapping. Run the mapping again.", 409);
        }
      }
      await tx.citationGround.deleteMany({ where: { caseId, source: "AI" } });
      if (rows.length === 0) return;
      await tx.citationGround.createMany({
        data: rows.map((row) => ({ ...row, caseId, source: "AI" as const })),
        skipDuplicates: true,
      });
    }, inputs ? { isolationLevel: Prisma.TransactionIsolationLevel.Serializable } : undefined);
    return this.list(caseId);
  }
}

import { AuthorityKind, AuthoritySource, AuthorityStance, Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import HttpError from "../utils/http-error";

export interface CaseAuthorityInput {
  kind: AuthorityKind;
  stance: AuthorityStance;
  title: string;
  subtitle?: string | null;
  citation?: string | null;
  rationale?: string | null;
  findingId?: string | null;
  resolvedLawId?: string | null;
  krAuthority?: Prisma.InputJsonValue;
  source?: AuthoritySource;
  jevStance?: AuthorityStance | null;
  jevConfidence?: number | null;
}

export default class CaseAuthorityRepo {
  static async find(id: string, caseId: string) {
    return prisma.caseAuthority.findFirst({ where: { id, caseId } });
  }

  static async list(caseId: string) {
    return prisma.caseAuthority.findMany({ where: { caseId }, orderBy: { createdAt: "asc" } });
  }

  static async create(caseId: string, data: CaseAuthorityInput) {
    return prisma.caseAuthority.create({ data: { caseId, ...data } });
  }

  static async update(
    id: string,
    caseId: string,
    data: Partial<Pick<CaseAuthorityInput, "stance" | "title" | "subtitle" | "citation" | "rationale" | "findingId" | "resolvedLawId" | "krAuthority">>,
    expectedUpdatedAt?: Date,
  ) {
    if (expectedUpdatedAt) {
      return prisma.caseAuthority.update({
        where: { id, caseId, updatedAt: expectedUpdatedAt },
        data: { ...data, updatedAt: new Date(Math.max(Date.now(), expectedUpdatedAt.getTime() + 1)) },
      }).catch((error: unknown) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
          throw new HttpError("The authority changed while it was being checked. Reload it and try again.", 409);
        }
        throw error;
      });
    }
    const existing = await prisma.caseAuthority.findFirst({ where: { id, caseId } });
    if (!existing) return null;
    return prisma.caseAuthority.update({ where: { id }, data });
  }

  static async delete(id: string, caseId: string) {
    const { count } = await prisma.caseAuthority.deleteMany({ where: { id, caseId } });
    return count > 0;
  }

  /** Swaps the case's AI-suggested authorities for `rows` in one transaction. The lawyer's own
   * (MANUAL) authorities are never touched. */
  static async replaceAiAuthorities(caseId: string, rows: Omit<CaseAuthorityInput, "source">[]) {
    return prisma.$transaction(async (tx) => {
      await tx.caseAuthority.deleteMany({ where: { caseId, source: "AI" } });
      if (rows.length) {
        await tx.caseAuthority.createMany({ data: rows.map((row) => ({ ...row, caseId, source: "AI" as const })) });
      }
      return tx.caseAuthority.findMany({ where: { caseId }, orderBy: { createdAt: "asc" } });
    });
  }

  /** A ground is a LEGAL_ISSUE finding on the same case — anything else must not be linkable.
   * Returns its label (what Jev reads as the ground), or null when it isn't one. */
  static async findGroundLabel(findingId: string, caseId: string) {
    const finding = await prisma.caseFinding.findFirst({
      where: { id: findingId, caseId, category: "LEGAL_ISSUE" },
      select: { label: true },
    });
    return finding?.label ?? null;
  }
}

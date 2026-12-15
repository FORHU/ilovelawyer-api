import { filedPartyWhere } from "../constants/case-party.constants";
import { CaseStatus, Prisma } from "@prisma/client";
import { noteFields } from "./document-note.repository";
import prisma from "../lib/prisma";

/** What the client app shows of a case: its details, the people in it, its documents, and the
 * one consultation its chat runs in. */
const CLIENT_CASE_INCLUDE = {
  parties: { where: filedPartyWhere, orderBy: { id: "asc" } },
  documents: {
    where: { status: "ACTIVE" },
    select: { id: true, name: true, category: true, folderId: true, folder: { select: { name: true } }, documentType: true, failureReason: true, evidenceSuggestionId: true, evidenceSource: true, ragStatus: true, fileSize: true, createdAt: true, ...noteFields },
    orderBy: { createdAt: "asc" },
  },
  consultations: {
    where: { status: "ACTIVE" },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: 1,
  },
} satisfies Prisma.CaseInclude;

export type ClientCaseRow = NonNullable<Awaited<ReturnType<typeof ClientCaseRepo.findById>>>;

export default class ClientCaseRepo {
  /** A client's cases, all in their personal workspace, most recently changed first. */
  static async list(organizationId: string, status: CaseStatus = "ACTIVE") {
    return prisma.case.findMany({
      where: { organizationId, status, clientPurgeAt: null },
      orderBy: { updatedAt: "desc" },
      include: CLIENT_CASE_INCLUDE,
    });
  }

  static async findById(id: string, organizationId: string, db: Prisma.TransactionClient = prisma) {
    return db.case.findFirst({ where: { id, organizationId, status: "ACTIVE", clientPurgeAt: null }, include: CLIENT_CASE_INCLUDE });
  }

  /** Active or archived: for restoring and deleting an archived case. */
  static async findAnyById(id: string, organizationId: string) {
    return prisma.case.findFirst({ where: { id, organizationId, clientPurgeAt: null }, include: CLIENT_CASE_INCLUDE });
  }

  /** Whether the case is archived, or already pending deletion: what a KR delete checks first (#1087). */
  static async removalState(id: string, organizationId: string, userId: string) {
    return prisma.case.findFirst({ where: { id, organizationId, userId }, select: { status: true, clientPurgeAt: true } });
  }

  /** Forgets the stored check, so the next read asks Jev again (the case's details changed). */
  static async clearReadiness(id: string) {
    await prisma.case.update({ where: { id }, data: { lawyerReadiness: Prisma.DbNull } });
  }

  /** A story may supply missing location fields while Questions is opened. A concurrent edit
   * invalidates the snapshot so the next start uses the client's newer case details. */
  static async fillStoryPlace(row: ClientCaseRow, organizationId: string, town: string, region: string | null, sourceAt?: Date): Promise<boolean> {
    const result = await prisma.case.updateMany({
      where: { id: row.id, organizationId, status: "ACTIVE", clientPurgeAt: null, clientLocationUpdatedAt: row.clientLocationUpdatedAt,
        jurisdiction: row.jurisdiction, ukJurisdiction: row.ukJurisdiction, outsideUk: row.outsideUk },
      data: { jurisdiction: town, ukJurisdiction: region, outsideUk: false, clientLocationUpdatedAt: sourceAt, lawyerReadiness: Prisma.DbNull },
    });
    return result.count === 1;
  }

  /** Change only the explicitly corrected roles while holding the case's roster revision. */
  static async correctPartyRoles(row: ClientCaseRow, organizationId: string, changes: { id?: string; name: string; designation: string }[], sourceAt: Date) {
    return prisma.$transaction(async tx => {
      const claimed = await tx.case.updateMany({ where: { id: row.id, organizationId, status: "ACTIVE", clientPurgeAt: null,
        clientPartiesUpdatedAt: row.clientPartiesUpdatedAt }, data: { lawyerReadiness: Prisma.DbNull } });
      if (!claimed.count) return false;
      for (const change of changes) {
        if (change.id) await tx.party.update({ where: { id: change.id }, data: { designation: change.designation } });
        else await tx.party.create({ data: { caseId: row.id, name: change.name, designation: change.designation } });
      }
      await tx.case.update({ where: { id: row.id }, data: { clientPartiesUpdatedAt: sourceAt } });
      return true;
    });
  }

  /** Stores Jev's readiness check, and the case areas it settled on once the case is ready. */

  static async saveReadiness(id: string, readiness: Prisma.InputJsonValue, caseAreas?: string[]) {
    await prisma.case.update({ where: { id }, data: { lawyerReadiness: readiness, ...(caseAreas ? { caseAreas } : {}) } });
  }
}

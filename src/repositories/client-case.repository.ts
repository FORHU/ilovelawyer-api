import { filedPartyWhere } from "../constants/case-party.constants";
import { CaseStatus, Prisma } from "@prisma/client";
import { noteFields } from "./document-note.repository";
import prisma from "../lib/prisma";
import type { TitleTranslations } from "../utils/intake-translation";
import ClientRequestRepo from "./client-request.repository";

/** What the client app shows of a case: its details, the people in it, its documents, and the
 * one consultation its chat runs in. */
const CLIENT_CASE_INCLUDE = {
  parties: { where: filedPartyWhere, orderBy: { id: "asc" } },
  documents: {
    where: { status: "ACTIVE" },
    select: { id: true, name: true, mimeType: true, category: true, folderId: true, folder: { select: { name: true } }, documentType: true, failureReason: true, evidenceSuggestionId: true, evidenceSource: true, ragStatus: true, fileSize: true, createdAt: true, evidenceQuestion: true, ...noteFields },
    orderBy: { createdAt: "asc" },
  },
  consultations: {
    where: { status: "ACTIVE" },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: 1,
  },
  // The lawyer chosen first, with what the client app checks they take the case on.
  chosenLawyer: {
    select: {
      id: true,
      name: true,
      clientRequestProfile: {
        select: {
          country: true,
          verificationStatus: true,
          practiceAreas: { select: { practiceArea: { select: { caseArea: true, isActive: true } } } },
          ukRegistration: { select: { qualifiedJurisdictions: true } },
        },
      },
    },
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

  /** Keeps the language the client has the app in on their case (Case.clientAppLanguage), so the
   * case's background AI runs write in it. Writes only when it changed. Scoped to the client's own
   * workspace, so a case id from someone else's workspace changes nothing. */
  static async recordAppLanguage(id: string, organizationId: string, language: string): Promise<void> {
    await prisma.case.updateMany({
      where: { id, organizationId, OR: [{ clientAppLanguage: null }, { clientAppLanguage: { not: language } }] },
      data: { clientAppLanguage: language },
    });
  }

  /** Active or archived: for restoring and deleting an archived case. */
  static async findAnyById(id: string, organizationId: string) {
    return prisma.case.findFirst({ where: { id, organizationId, clientPurgeAt: null }, include: CLIENT_CASE_INCLUDE });
  }

  /** Keeps the lawyer the client chose on the case, or clears it (null). Not kept once a request is
   * open: false then. `onlyIfNone` leaves a choice the case already has.
   *
   * In SQL, here and in clearChosenLawyer, so updatedAt stays: the case itself didn't change, and a
   * chat answer being written is refused when it moves (client-conversation.service.ts). */
  static async setChosenLawyer(id: string, organizationId: string, lawyerId: string | null, { onlyIfNone = false } = {}): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
      // The lock a request is created under (ClientRequestRepo.create), so neither misses the other.
      await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${id} FOR UPDATE`;
      if (lawyerId && (await ClientRequestRepo.findOpenForCase(id, tx))) return false;
      await tx.$executeRaw`UPDATE "Case" SET "chosenLawyerId" = ${lawyerId}
        WHERE id = ${id} AND "organizationId" = ${organizationId} AND status = 'ACTIVE' AND "clientPurgeAt" IS NULL
          AND (NOT ${onlyIfNone}::boolean OR "chosenLawyerId" IS NULL)`;
      return true;
    });
  }

  /** A request was made for the case: the lawyer chosen first has had their turn. Inside the
   * transaction that makes the request. */
  static async clearChosenLawyer(id: string, tx: Prisma.TransactionClient) {
    await tx.$executeRaw`UPDATE "Case" SET "chosenLawyerId" = NULL WHERE id = ${id} AND "chosenLawyerId" IS NOT NULL`;
  }

  /** Keeps the AI-suggested title in another language, for as long as the case still has that title.
   * In SQL so updatedAt stays, as in setChosenLawyer. */
  static async saveTitleTranslations(id: string, titles: TitleTranslations) {
    await prisma.$executeRaw`UPDATE "Case" SET "titleTranslations" =
        CASE WHEN "titleTranslations"->>'source' = ${titles.source} THEN "titleTranslations" ELSE '{}'::jsonb END || ${JSON.stringify(titles)}::jsonb
      WHERE id = ${id} AND "caseName" = ${titles.source}`;
  }

  /** Forgets the stored check, so the next read asks Jev again (the case's details changed). */
  static async clearReadiness(id: string) {
    await prisma.case.update({ where: { id }, data: { lawyerReadiness: Prisma.DbNull } });
  }

  /** A story may supply missing location fields while Questions is opened. A concurrent edit
   * invalidates the snapshot so the next start uses the client's newer case details. */
  /** `clientRegion` is the region off the UK site (Case.region), left alone when undefined. */
  static async fillStoryPlace(row: ClientCaseRow, organizationId: string, town: string, region: string | null, sourceAt?: Date, clientRegion?: string | null): Promise<boolean> {
    const result = await prisma.case.updateMany({
      where: { id: row.id, organizationId, status: "ACTIVE", clientPurgeAt: null, clientLocationUpdatedAt: row.clientLocationUpdatedAt,
        jurisdiction: row.jurisdiction, ukJurisdiction: row.ukJurisdiction, outsideUk: row.outsideUk },
      data: { jurisdiction: town, ukJurisdiction: region, outsideUk: false, clientLocationUpdatedAt: sourceAt, lawyerReadiness: Prisma.DbNull,
        ...(clientRegion !== undefined && { region: clientRegion }) },
    });
    return result.count === 1;
  }

  /** #928: the region alone, when the client named it and nobody had set one: Scotland on the UK site
   * (ukJurisdiction), a province or region elsewhere (region). The town stays as it is. Held to the
   * location as read, like fillStoryPlace, so an edit made meanwhile wins. */
  static async fillStoryRegion(row: ClientCaseRow, organizationId: string, region: { ukJurisdiction: string } | { region: string }, sourceAt?: Date): Promise<boolean> {
    const result = await prisma.case.updateMany({
      where: { id: row.id, organizationId, status: "ACTIVE", clientPurgeAt: null, clientLocationUpdatedAt: row.clientLocationUpdatedAt,
        jurisdiction: row.jurisdiction, ukJurisdiction: row.ukJurisdiction, outsideUk: row.outsideUk, region: row.region },
      data: { ...region, ...("ukJurisdiction" in region && { outsideUk: false }), ...(sourceAt && { clientLocationUpdatedAt: sourceAt }), lawyerReadiness: Prisma.DbNull },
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

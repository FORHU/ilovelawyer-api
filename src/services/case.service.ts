import CaseRepo, { CaseData, CaseListOrder, CaseListSort } from "../repositories/case.repository";
import OrganizationRepo from "../repositories/organization.repository";
import HttpError from "../utils/http-error";
import CaseAccess from "../utils/case-access";
import FileSvc from "./files.service";
import DocumentSvc from "./document.service";
import DocumentRepo from "../repositories/document.repository";
import DocumentExtractionQueue from "../queues/document-extraction.queue";
import prisma from "../lib/prisma";
import { s3UrlForKey } from "../utils/s3";
import { DOCUMENT_CONFIRM_TX_TIMEOUT_MS } from "../constants";
import { IncomingCaseDocument, CaseWithParties } from "../types/case.types";
import { CasePermission, CaseStatus, OrganizationRole } from "@prisma/client";
import SecurityAuditSvc from "./security-audit.service";
import AccountLimitsSvc from "./account-limits.service";
import { unsharedClientDocumentCount } from "../markets/kr/approved-handoff";
import type { WorkspaceScope } from "../utils/workspace";
import { partyDesignationFor } from "../utils/party-designation";

export default class CaseSvc {
  /** Creating a case gives the creator the access their role doesn't: a MANAGER/MEMBER gets an
   * EDIT grant, so they can work on their own matter (an owner, admin or manager can lower or
   * remove it later). `confidential` puts the case behind a wall from the start, never visible to
   * the rest of the firm; like marking one later (OrganizationSvc.setConfidential), the creator
   * gets an ADMIN grant so they keep it and can bring teammates in. Both are audited. */
  static async create(
    scope: WorkspaceScope,
    userId: string,
    role: OrganizationRole,
    data: CaseData & { caseName: string; confidential?: boolean },
  ) {
    const caseLimit = await AccountLimitsSvc.assertCanCreateCase(userId);
    const { confidential = false, ...fields } = data;
    if (confidential && (!scope.organizationId || (await OrganizationRepo.isPersonal(scope.organizationId)))) {
      throw new HttpError("A case in your portfolio is already private to you", 400);
    }

    // The check above passes for every create sent at once, so with a limit the count is taken
    // again under a lock on the lawyer, in the same transaction as the write.
    const created = caseLimit
      ? await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`case-create:${userId}`}))`;
          if ((await tx.case.count({ where: { userId } })) >= caseLimit) throw AccountLimitsSvc.caseLimitReached(caseLimit);
          return CaseRepo.create(scope, userId, { ...fields, confidential }, tx);
        })
      : await CaseRepo.create(scope, userId, { ...fields, confidential });
    const permission: CasePermission | null = confidential ? "ADMIN" : role === "MANAGER" || role === "MEMBER" ? "EDIT" : null;
    if (permission) {
      await OrganizationRepo.grantCaseAccess(created.id, userId, permission);
      await OrganizationRepo.writeAudit({ caseId: created.id, actorId: userId, action: "case.grant_access", payload: { userId, permission, reason: "creator" } });
      await SecurityAuditSvc.record({
        action: "case.access_granted",
        actorId: userId,
        organizationId: scope.organizationId,
        targetType: "user",
        targetId: userId,
        caseId: created.id,
        payload: { permission, reason: "creator" },
      });
    }
    if (confidential) {
      await OrganizationRepo.writeAudit({ caseId: created.id, actorId: userId, action: "case.confidential_set" });
      await SecurityAuditSvc.record({
        action: "case.confidential_changed",
        actorId: userId,
        organizationId: scope.organizationId,
        targetType: "case",
        targetId: created.id,
        targetName: created.caseName,
        caseId: created.id,
        payload: { from: false, to: true },
      });
    }
    return created;
  }

  static async list(
    scope: WorkspaceScope,
    userId: string,
    page: number,
    limit: number,
    search?: string,
    status?: CaseStatus,
    createdBy?: string,
    sort?: CaseListSort,
    order?: CaseListOrder,
  ) {
    const result = await CaseRepo.list(scope, userId, page, limit, search, status, createdBy, sort, order);
    // Per row, since a grant (a creator's included) lets someone change one case and not the next.
    const [data, editable] = await Promise.all([
      CaseRepo.withCopyContext(result.data, userId),
      CaseAccess.editableIds(result.data.map((c) => c.id), userId),
    ]);
    return { ...result, data: data.map((c) => ({ ...c, canEdit: editable.has(c.id) })) };
  }

  /** "Last opened" for the requesting user. Org-scoped existence check first so a caseId from
   * another organization can't be stamped, and one they can't open (#346) isn't either. */
  static async markOpened(id: string, scope: WorkspaceScope, userId: string) {
    await CaseAccess.loadAccessibleCase(id, userId);
    const caseRecord = await CaseRepo.findById(id, scope);
    if (!caseRecord) throw new HttpError("Case not found", 404);
    await CaseRepo.markOpened(id, userId);
  }

  /** The case, for a user who can open it (CaseAccess — a confidential case 404s for anyone walled
   * off from it, #346) in this organization. A portfolio copy also says how it relates to its
   * original (see CaseRepo.withCopyContext) — what the case page shows. The AI allowance is
   * account-level now, not per case — see GET /api/users/me/ai-allowance (AccountLimitsSvc). */
  static async getById(id: string, scope: WorkspaceScope, userId: string) {
    await CaseAccess.loadAccessibleCase(id, userId);
    const caseRecord = await CaseRepo.findById(id, scope);
    if (!caseRecord) throw new HttpError("Case not found", 404);
    const [withContext] = await CaseRepo.withCopyContext([caseRecord], userId);
    return withContext;
  }

  /** getById for the case page (GET /api/my-cases/:id), where Studio → Documents notes the client's
   * files that couldn't be shared (ilovelawyer-client#316). Kept off getById, which chat and other
   * callers use only as an access check. */
  static async getDetail(id: string, scope: WorkspaceScope, userId: string) {
    const found = await CaseSvc.getById(id, scope, userId);
    return { ...found, unsharedClientDocumentCount: await unsharedClientDocumentCount(id, found.unsharedClientDocumentCount) };
  }

  /** update/archive/unarchive (and their bulk forms, which loop these) take the same bar as
   * editing anything inside the case — CaseAccess.assertCanEdit: org OWNER/ADMIN, or an explicit
   * EDIT/ADMIN grant (which a MANAGER/MEMBER gets on the cases they create). delete takes more:
   * see CaseAccess.assertCanDelete. Before #345 they scoped by organizationId alone, so a plain
   * member could delete a whole case while unable to edit one finding in it. The
   * organizationId scoping below still applies on top: a grant on a case in another
   * organization doesn't reach it through this one. */
  static async update(id: string, scope: WorkspaceScope, actorId: string, data: CaseData) {
    await CaseAccess.assertCanEdit(id, actorId);
    const updated = await CaseRepo.update(id, scope, data);
    if (!updated) throw new HttpError("Case not found", 404);
    return CaseRepo.findById(id, scope);
  }

  /** Document.caseId's FK is ON DELETE SET NULL, not CASCADE (see schema) — nothing removes a
   * case's documents automatically when the Case row goes, so each is deleted explicitly first,
   * through the same path DocumentSvc.delete's single-document endpoint uses (drops its RAG
   * chunks via cascade, marks its File FOR_DELETION for the cleanup sweep). Existence/ownership
   * is checked up front so a caseId from another organization can't reach listAllByCase at all;
   * listAllByCase itself is also scoped to the case's own organization (#373), so a document
   * mis-attached to this case from elsewhere is left out of the cascade rather than failing it. */
  static async delete(id: string, scope: WorkspaceScope, actorId: string) {
    // Stricter than archive: an EDIT/ADMIN grant doesn't reach it (CaseAccess.assertCanDelete).
    await CaseAccess.assertCanDelete(id, actorId);
    const caseRecord = await CaseRepo.findById(id, scope);
    if (!caseRecord) throw new HttpError("Case not found", 404);

    const docs = await DocumentRepo.listAllByCase(id);
    for (const doc of docs) {
      await DocumentSvc.delete(doc.id, scope, actorId);
    }

    await CaseRepo.delete(id, scope);
    await SecurityAuditSvc.record({
      action: "case.deleted",
      actorId,
      organizationId: scope.organizationId,
      targetType: "case",
      targetId: id,
      targetName: caseRecord.caseName,
      caseId: id,
      payload: { documentsDeleted: docs.length },
    });
  }

  /** Bulk delete from the case list — loops delete() (document cleanup included) over every
   * selected id with allSettled so one missing case doesn't fail the rest of the batch. Mirrors
   * archiveMany below; `succeeded` is the deleted ids, since there's no row left to return. */
  static async deleteMany(ids: string[], scope: WorkspaceScope, actorId: string) {
    const results = await Promise.allSettled(ids.map((id) => this.delete(id, scope, actorId)));
    const succeeded: string[] = [];
    const failed: { id: string; error: string }[] = [];
    results.forEach((result, i) => {
      if (result.status === "fulfilled") succeeded.push(ids[i]);
      else failed.push({ id: ids[i], error: result.reason instanceof Error ? result.reason.message : "Failed to delete case" });
    });
    return { succeeded, failed };
  }

  /** Archiving/unarchiving are independent of delete — an archived case can still be deleted,
   * and archiving never blocks anything else on the case (documents, chat, auto-refresh all
   * keep working identically). Gated like update/delete above. */
  static async archive(id: string, scope: WorkspaceScope, actorId: string) {
    await CaseAccess.assertCanEdit(id, actorId);
    const updated = await CaseRepo.setStatus(id, scope, "ARCHIVED");
    if (!updated) throw new HttpError("Case not found", 404);
    await OrganizationRepo.writeAudit({ caseId: id, actorId, action: "case.archive" });
    // Cascades into the case's own documents — see DocumentSvc.archiveByCase.
    await DocumentSvc.archiveByCase(id, scope, actorId);
    return updated;
  }

  /** Bulk "Select All" archive from the Active Cases tab — loops archive() (cascade included)
   * over every selected id with allSettled so one missing/already-archived case doesn't fail the
   * rest of the batch. Mirrors unarchiveMany below. */
  static async archiveMany(ids: string[], scope: WorkspaceScope, actorId: string) {
    const results = await Promise.allSettled(ids.map((id) => this.archive(id, scope, actorId)));
    const succeeded: Awaited<ReturnType<typeof CaseRepo.setStatus>>[] = [];
    const failed: { id: string; error: string }[] = [];
    results.forEach((result, i) => {
      if (result.status === "fulfilled") succeeded.push(result.value);
      else failed.push({ id: ids[i], error: result.reason instanceof Error ? result.reason.message : "Failed to archive case" });
    });
    return { succeeded, failed };
  }

  static async unarchive(id: string, scope: WorkspaceScope, actorId: string) {
    await CaseAccess.assertCanEdit(id, actorId);
    const updated = await CaseRepo.setStatus(id, scope, "ACTIVE");
    if (!updated) throw new HttpError("Case not found", 404);
    await OrganizationRepo.writeAudit({ caseId: id, actorId, action: "case.unarchive" });
    // Cascades into the case's own documents, mirroring archive()'s cascade above — otherwise a
    // restored case would show back up as Active while its documents stayed stuck in Archived.
    await DocumentSvc.unarchiveByCase(id, scope, actorId);
    return updated;
  }

  /** Bulk "Select All" restore from the Archived Cases tab — loops unarchive() (cascade included)
   * over every selected id with allSettled so one missing/already-active case doesn't fail the
   * rest of the batch. */
  static async unarchiveMany(ids: string[], scope: WorkspaceScope, actorId: string) {
    const results = await Promise.allSettled(ids.map((id) => this.unarchive(id, scope, actorId)));
    const succeeded: Awaited<ReturnType<typeof CaseRepo.setStatus>>[] = [];
    const failed: { id: string; error: string }[] = [];
    results.forEach((result, i) => {
      if (result.status === "fulfilled") succeeded.push(result.value);
      else failed.push({ id: ids[i], error: result.reason instanceof Error ? result.reason.message : "Failed to restore case" });
    });
    return { succeeded, failed };
  }

  /**
   * Formats a Case's structured fields as plain text so the AI has the case's
   * details without the user re-explaining them each message. Re-run per message
   * (not cached) so edits to the Case are reflected immediately, never stale.
   * `caseAreaNames` names a client case's areas (CaseAreaSvc.refsOf); without it, their codes.
   * `tenantCode` puts each party's designation in its site's words (UK: Claimant, not Plaintiff).
   */
  static formatForAiContext(caseRecord: CaseWithParties, caseAreaNames: string[] = caseRecord.caseAreas ?? [], tenantCode?: string | null): string {
    const lines: string[] = [`Case: ${caseRecord.caseName}`];

    if (caseAreaNames.length) lines.push(`Kind of Problem: ${caseAreaNames.join(", ")}`);
    if (caseRecord.actionType) lines.push(`Type of Action: ${caseRecord.actionType}`);
    if (caseRecord.jurisdiction) lines.push(`Jurisdiction: ${caseRecord.jurisdiction}`);
    if (caseRecord.ukJurisdiction) lines.push(`UK Jurisdiction: ${caseRecord.ukJurisdiction}`);

    if (caseRecord.parties && caseRecord.parties.length > 0) {
      lines.push("Parties:");
      for (const party of caseRecord.parties) {
        lines.push(`- ${party.name} (${partyDesignationFor(party.designation, tenantCode)})`);
      }
    }

    if (caseRecord.notes) lines.push(`Notes: ${caseRecord.notes}`);

    return lines.join("\n");
  }

  static async handleCreateCaseWithDocument(
    caseData: { caseId: string; scope: WorkspaceScope; userId: string },
    documentData: IncomingCaseDocument[],
  ) {
    // In this organization and a case the uploader can open — not a confidential one walled off
    // from them (#346).
    await this.getById(caseData.caseId, caseData.scope, caseData.userId);

    // fileUrl is derived from s3Key server-side, never accepted from the client (spoofing risk:
    // a client-supplied fileUrl could point a row at an S3 object it doesn't own).
    const filesToCreate: Express.FileTypes[] = documentData.map((doc) => ({
      filename: doc.filename,
      fileUrl: s3UrlForKey(doc.s3Key),
      s3Key: doc.s3Key,
      metaData: doc.metaData,
    }));

    const createdDocuments = await prisma.$transaction(async (tx) => {
      await DocumentSvc.checkUploads(caseData.userId, documentData.map(doc => ({ key: doc.s3Key, name: doc.filename,
        fileSize: doc.metaData.fileSize, contentType: doc.metaData.mimeType })), caseData.caseId, undefined, tx);
      const files = await FileSvc.createFile(filesToCreate, tx);

      const userDocumentData = files.map((file, i) => ({
        organizationId: caseData.scope.organizationId,
        userId: caseData.userId,
        caseId: caseData.caseId,
        name: file.filename ?? "",
        fileId: file.id,
        documentType: documentData[i].metaData.documentType,
        fileSize: documentData[i].metaData.fileSize,
        mimeType: documentData[i].metaData.mimeType,
        category: documentData[i].metaData.category,
      }));

      return DocumentRepo.createManyAndReturn(userDocumentData, tx);
    }, { timeout: DOCUMENT_CONFIRM_TX_TIMEOUT_MS });

    // Enqueued after the transaction commits — rows must exist before a worker reads them.
    // Extraction runs through DocumentExtractionQueue (concurrency 3), not 1:1 with confirm size.
    DocumentExtractionQueue.enqueueMany(createdDocuments.map((doc) => doc.id));

    return createdDocuments;
  }
}

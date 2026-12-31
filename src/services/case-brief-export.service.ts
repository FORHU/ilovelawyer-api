import CaseSnapshotSvc from "./case-snapshot.service";
import CaseAccess from "../utils/case-access";
import FilesRepo from "../repositories/files.repository";
import CaseBriefExportRepo from "../repositories/case-brief-export.repository";
import { briefFilename, buildBriefDocument } from "../utils/case-brief-document";
import { krCaseAnalysisLanguage } from "../utils/case-analysis-language";
import { renderBriefToDocx } from "../utils/case-brief-docx-renderer";
import { renderBriefToPdf } from "../utils/case-brief-pdf-renderer";
import { uploadToS3, getProxyFileUrl } from "../utils/s3";
import SecurityAuditSvc from "./security-audit.service";
import AuditSvc, { AuditAction } from "./audit.service";
import AuthRepo from "../repositories/auth.repository";
import HttpError from "../utils/http-error";
import { TRIAL_SAMPLE_CASE_ID } from "../config";

export type CaseBriefFormat = "docx" | "pdf";

const CONTENT_TYPES: Record<CaseBriefFormat, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
};

/** The filename has to ride in the token: without it /files/<token> sends no Content-Disposition
 * filename, and the browser saves the brief under the JWT itself, with no extension. Inline, not
 * attachment, because the Preview tab renders this same URL in an <iframe>; the Download button's
 * same-origin <a download> still forces a save. */
function briefFileUrl(key: string, filename: string | null, ref: { exportId: string; caseId: string }): string {
  return getProxyFileUrl(key, {
    filename: filename ?? undefined,
    disposition: "inline",
    audit: { kind: "case_brief", id: ref.exportId, caseId: ref.caseId },
  });
}

export default class CaseBriefExportSvc {
  /** Same case access as the snapshot — CaseSnapshotSvc.get() already calls
   * CaseAccess.loadAccessibleCase internally, so this needs no separate access check.
   * Every call is logged to history (§CaseBriefExportRepo) — preview and download alike, no
   * distinction between the two; a lawyer opening the preview is still "generating a brief" as
   * far as history is concerned (confirmed with the user rather than assumed). */
  static async export(caseId: string, userId: string, format: CaseBriefFormat) {
    // A trial guest looking at the shared sample case gets the brief its owner generated, so every
    // guest sees the same file and no guest adds an export (or a history row) of their own.
    if (caseId === TRIAL_SAMPLE_CASE_ID && (await AuthRepo.findTrialState(userId))) {
      await CaseAccess.loadAccessibleCase(caseId, userId);
      const stored = await CaseBriefExportRepo.findLatest(caseId, format);
      if (!stored?.file.s3Key) throw new HttpError("The sample brief is not ready yet", 404);
      return { file: { id: stored.file.id, fileUrl: briefFileUrl(stored.file.s3Key, stored.file.filename, { exportId: stored.id, caseId }) } };
    }
    const snapshot = await CaseSnapshotSvc.get(caseId, userId);
    // A Korean case gets a Korean brief: the AI text already is, and the brief's own headings, cover
    // and footer follow it. Any other case stays English.
    const tenantCode = await CaseAccess.resolveTenantCode(caseId).catch(() => null);
    const language = tenantCode ? await krCaseAnalysisLanguage(caseId, tenantCode).catch(() => undefined) : undefined;
    const briefDoc = buildBriefDocument(snapshot, language === "ko" ? "ko" : "en");
    const buffer = format === "docx" ? await renderBriefToDocx(briefDoc) : await renderBriefToPdf(briefDoc);

    const key = `case-briefs/${caseId}/${Date.now()}.${format}`;
    const outputUri = await uploadToS3(key, buffer, CONTENT_TYPES[format]);
    const filename = briefFilename(snapshot.case.caseName, briefDoc.language, format);
    const file = await FilesRepo.create(filename, outputUri, key);
    const exportRow = await CaseBriefExportRepo.create(caseId, userId, format, file.id);
    await SecurityAuditSvc.record({
      action: "export.case_brief",
      actorId: userId,
      targetType: "file",
      targetId: file.id,
      caseId,
      payload: { format, exportId: exportRow.id },
    });
    await AuditSvc.record({ action: AuditAction.CaseBriefExported, actorId: userId, caseId, payload: { format, fileId: file.id } });

    return { file: { id: file.id, fileUrl: briefFileUrl(key, filename, { exportId: exportRow.id, caseId }) } };
  }

  /** History listing needs its own access check — unlike export(), it never calls
   * CaseSnapshotSvc.get(), so nothing else here does that check implicitly. Read-level access,
   * matching the snapshot/export endpoints it sits alongside.
   * Cursor-paginated for infinite scroll (not numbered pages) — same nextCursor convention as
   * NotificationSvc.list: present only when a full page came back, since that's the only case
   * where there might be more. */
  static async listHistory(caseId: string, userId: string, filters: { limit?: number; cursor?: string } = {}) {
    await CaseAccess.loadAccessibleCase(caseId, userId);
    const rows = await CaseBriefExportRepo.listByCase(caseId, filters);
    const items = await Promise.all(
      rows.map(async (row) => ({
        id: row.id,
        format: row.format as CaseBriefFormat,
        createdAt: row.createdAt,
        file: { id: row.file.id, fileUrl: row.file.s3Key ? briefFileUrl(row.file.s3Key, row.file.filename, { exportId: row.id, caseId }) : null },
      })),
    );
    const nextCursor = filters.limit && items.length === filters.limit ? items[items.length - 1]!.id : null;
    return { items, nextCursor };
  }
}

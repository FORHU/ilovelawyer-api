import ClientEvidenceDraftSvc from "./client-evidence-draft.service";
import path from "path";
import ClientCaseSvc, { type ClientWorkspace } from "./client-case.service";
import GmailMailboxSvc from "./gmail-mailbox.service";
import SecurityAuditSvc from "./security-audit.service";
import AuthRepo from "../repositories/auth.repository";
import HttpError from "../utils/http-error";
import { uploadToS3 } from "../utils/s3";
import { emailBodyText, renderEmailPdf } from "../utils/email-pdf-renderer";
import { ALLOWED_DOCUMENT_FILENAME_PATTERN } from "../constants";

export interface GmailCaseImportInput {
  messageId: string;
  /** Add the email itself, as a PDF. */
  includeEmail: boolean;
  /** Attachments to add, each as its own document (partIds from the message view). */
  attachmentPartIds: string[];
  /** The evidence step's suggestion this email answers: the first document added fills it. */
  missingEvidenceId?: string;
}

/** A name that's safe as a document and file name: no path or control characters, no runs of
 * spaces, at most `max` characters before the extension. */
export function safeFileName(name: string, ext: string, max = 120): string {
  const base = name
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
  return `${base || "Email"}${ext}`;
}

/** "Email - Deposit dispute - 2026-03-03.pdf" */
export function emailPdfName(subject: string | null, date: string | null): string {
  const day = date && !Number.isNaN(new Date(date).getTime()) ? ` - ${new Date(date).toISOString().slice(0, 10)}` : "";
  return safeFileName(`Email - ${subject?.trim() || "(no subject)"}${day}`, ".pdf");
}

/** Whether a case can take this file as a document: the same types an upload accepts. */
export function isSupportedAttachment(filename: string): boolean {
  return ALLOWED_DOCUMENT_FILENAME_PATTERN.test(filename);
}

/**
 * Adds an email from the client's connected Gmail to one of their cases (EPIC #982, #986/#987):
 * the email as a PDF (headers, body and attachment list) and any chosen attachments, each as its
 * own case document. The client picks exactly what's added; nothing else is copied.
 *
 * Everything is read and rendered before anything is saved, so a Gmail error adds nothing. Each
 * file then goes through ClientCaseSvc.addDocument like an upload: extraction runs, the AI can use
 * it once READY, and an engaged lawyer is told.
 */
export default class GmailCaseImportSvc {
  /** Puts a file in S3 (a seam for the specs, which never reach S3). */
  static upload: (key: string, body: Buffer, contentType: string) => Promise<unknown> = uploadToS3;

  private static async prepare(workspace: ClientWorkspace, userId: string, caseId: string, input: GmailCaseImportInput) {
    const partIds = [...new Set(input.attachmentPartIds)];
    if (!input.includeEmail && partIds.length === 0) {
      throw new HttpError("Choose the email or at least one attachment to add.", 400);
    }
    await ClientCaseSvc.load(workspace, caseId);

    const { message, files } = await GmailMailboxSvc.getMessageWithAttachments(userId, input.messageId, partIds);
    const unsupported = files.filter((f) => !isSupportedAttachment(f.filename));
    if (unsupported.length) {
      throw new HttpError(
        `${unsupported.map((f) => f.filename).join(", ")} can't be added to a case: that file type isn't supported.`,
        400,
        "GMAIL_ATTACHMENT_UNSUPPORTED",
        { filenames: unsupported.map((f) => f.filename) },
      );
    }

    const toSave: { name: string; buffer: Buffer; contentType: string }[] = files.map((f) => ({
      name: safeFileName(path.basename(f.filename, path.extname(f.filename)), path.extname(f.filename)),
      buffer: f.buffer,
      contentType: f.mimeType,
    }));
    if (input.includeEmail) {
      const mailbox = (await AuthRepo.findGmailTokens(userId))?.gmailEmail ?? null;
      const added = new Set(partIds);
      const pdf = await renderEmailPdf({
        subject: message.subject,
        from: message.from,
        to: message.to,
        cc: message.cc,
        bcc: message.bcc,
        dateHeader: message.dateHeader,
        date: message.date,
        messageIdHeader: message.messageIdHeader,
        body: emailBodyText(message.textBody, message.htmlBody),
        attachments: message.attachments.filter((a) => !a.inline).map((a) => ({ filename: a.filename, size: a.size, addedToCase: added.has(a.partId) })),
        mailbox,
        importedAt: new Date(),
      });
      toSave.unshift({ name: emailPdfName(message.subject, message.date), buffer: pdf, contentType: "application/pdf" });
    }

    return { message, partIds, toSave };
  }

  static async stage(workspace: ClientWorkspace, userId: string, caseId: string, input: GmailCaseImportInput) {
    const { toSave } = await this.prepare(workspace, userId, caseId, input);
    const created: string[] = [];
    try {
      for (const file of toSave) {
        const grant = await ClientEvidenceDraftSvc.start(workspace, userId, caseId,
          { filename: file.name, contentType: file.contentType, fileSize: file.buffer.length }, "GMAIL", input.missingEvidenceId);
        created.push(grant.id);
        await GmailCaseImportSvc.upload(grant.key, file.buffer, file.contentType);
        await ClientEvidenceDraftSvc.uploaded(workspace, userId, caseId, grant.id);
      }
    } catch (err) {
      await Promise.allSettled(created.map(id => ClientEvidenceDraftSvc.remove(workspace, userId, caseId, id)));
      throw err;
    }
    await SecurityAuditSvc.record({ action: "gmail.staged_for_case", actorId: userId, targetType: "case", targetId: caseId,
      payload: { messageId: input.messageId, attachmentPartIds: input.attachmentPartIds, includeEmail: input.includeEmail, count: created.length } });
    return { count: created.length };
  }

  static async importToCase(workspace: ClientWorkspace, userId: string, caseId: string, input: GmailCaseImportInput) {
    const { message, partIds, toSave } = await this.prepare(workspace, userId, caseId, input);
    const documents = [];
    for (const [i, file] of toSave.entries()) {
      const { key } = await ClientCaseSvc.presignDocument(workspace, userId, caseId, {
        filename: file.name, contentType: file.contentType, fileSize: file.buffer.length,
      });
      await GmailCaseImportSvc.upload(key, file.buffer, file.contentType);
      documents.push(
        await ClientCaseSvc.addDocument(workspace, userId, caseId, {
          key,
          name: file.name,
          contentType: file.contentType,
          fileSize: file.buffer.length,
          // The email itself (or the first attachment) answers the suggestion it was added for.
          ...(i === 0 && input.missingEvidenceId ? { missingEvidenceId: input.missingEvidenceId } : {}),
        }),
      );
    }

    await SecurityAuditSvc.record({
      action: "gmail.imported_to_case",
      actorId: userId,
      targetType: "case",
      targetId: caseId,
      payload: { type: "gmail", messageId: message.id, email: input.includeEmail, attachmentPartIds: partIds, documentIds: documents.map((d) => d.id) },
    });
    return { documents };
  }
}

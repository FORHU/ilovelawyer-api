import crypto from "crypto";
import path from "path";
import type { Document, Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import type { ClientWorkspace } from "./client-case.service";
import { saveEvidenceDates } from "./client-timeline.service";
import { lockClientFolderCase, topLevelFolderFor } from "./client-document-folder.service";
import DocumentRepo from "../repositories/document.repository";
import FilesRepo from "../repositories/files.repository";
import FolderRepo from "../repositories/folder.repository";
import CaseTimelineRepo from "../repositories/case-timeline.repository";
import OrganizationRepo from "../repositories/organization.repository";
import DocumentChunkSvc from "./document-chunk.service";
import AuditSvc, { AuditAction } from "./audit.service";
import DocumentExtractionQueue from "../queues/document-extraction.queue";
import { s3UrlForKey, getPresignedUploadUrl, getProxyFileUrl, getObjectBuffer, getObjectHead, copyS3Object, uploadToS3, deleteFromS3 } from "../utils/s3";
import { CONTENT_SNIFF_BYTES, contentMatchesExtension, extensionOf, heicToJpeg } from "../utils/upload-content";
import logger from "../utils/logger";
import { extractText } from "../utils/document-text-extraction";
import { CLIENT_INTAKE_EVIDENCE_NOTE } from "../constants/missing-evidence.constants";
import HttpError from "../utils/http-error";
import CaseAccess from "../utils/case-access";
// Cycle with chat.service (it imports mapDocumentToDto from here) — safe, both are only used
// inside function bodies.
import ChatSvc from "./chat.service";
import ChatRepo from "../repositories/chat.repository";
import { ALLOWED_DOCUMENT_EXTENSIONS, DOCUMENT_CONFIRM_TX_TIMEOUT_MS } from "../constants";
import { DocumentStatus } from "@prisma/client";
import SecurityAuditSvc from "./security-audit.service";
import GraphifyEventsSvc from "./graphify-events.service";
import type { WorkspaceScope } from "../utils/workspace";

export interface EvidenceDraftFields {
  timelineEvents?: import("./evidence-date.service").EvidenceDate[];
  evidenceDraftId: string;
  evidenceSource: "FILE" | "GMAIL";
  evidenceSuggestionId?: string;
}

type OnBatchCreated = (tx: Prisma.TransactionClient, docs: Document[]) => Promise<void>;

/** One file of a batch confirm (createMany / createEach). */
export type BatchUploadItem = { key: string; name: string; contentType?: string; fileSize?: number; folderId?: string | null; category?: string; documentType?: string };

/** A file `createEach` refused, with the reason to show for it. */
export interface FailedUpload {
  key: string;
  name: string;
  error: string;
}

/** Flattens the related File row's fileUrl onto the Document, matching the Swagger `UserDocument`
 * contract (a top-level `fileUrl`, not a nested `file` object) — see docs/adr for the fileUrl gap
 * this closes: fileUrl was declared in the contract but no query ever included the File relation.
 * The bucket has no public-read policy (see utils/s3.ts), so a bare File.fileUrl 403s in a
 * browser anyway — this hands back a same-origin proxy link instead (see getProxyFileUrl), never
 * the stored fileUrl column, which may be a raw S3/CloudFront URL. Pre-migration rows with no
 * s3Key get null rather than that stored URL. */
export async function mapDocumentToDto<
  T extends {
    id: string;
    caseId?: string | null;
    file?: { fileUrl: string | null; s3Key: string | null; filename: string | null } | null;
  },
>(doc: T) {
  const { file, ...rest } = doc;
  const fileUrl = file?.s3Key ? documentFileUrl(file.s3Key, file.filename, { id: doc.id, caseId: doc.caseId }) : null;
  return { ...rest, fileUrl };
}

/** How long a case document's /files link works. An hour, so a preview, a long recording being
 * played and sought through, or a viewer tab left open keep working. Expiry is no longer what
 * guards access: FilesSvc.resolve re-checks on every open that the person the link was issued to
 * can still open the case (CaseAccess.canOpenCaseFile). */
export const DOCUMENT_LINK_SECONDS = 3600;

/** Carries the original filename in the token so the browser saves the document under it (the
 * S3 key is a timestamp, and without a filename the save dialog falls back to the JWT itself).
 * Inline, not attachment: Studio's Documents tile previews this same URL in an <iframe>. */
export function documentFileUrl(s3Key: string, filename: string | null, ref: { id: string; caseId?: string | null }, expiresIn = DOCUMENT_LINK_SECONDS): string {
  if (ref.caseId && s3Key.startsWith(`documents/cases/${ref.caseId}/approved/`)) {
    return `/api/auth/approved-original/${encodeURIComponent(ref.caseId)}/${encodeURIComponent(ref.id)}`;
  }
  return getProxyFileUrl(s3Key, {
    filename: filename ?? undefined,
    disposition: "inline",
    audit: { kind: "document", id: ref.id, caseId: ref.caseId ?? null },
    expiresIn,
  });
}

export default class DocumentSvc {
  /**
   * An upload may only name a case the uploader can actually open, in the organization they're
   * uploading under (#371). Before this, any caseId was taken on trust: every reader of a case's
   * documents finds them by caseId alone (DocumentRepo.listAllByCase, chat retrieval), so a
   * document attached to another firm's case — or to a confidential one the uploader is walled off
   * from (#346) — would be read into that case's AI analysis and chat answers.
   *
   * Uploading isn't editing: a plain member who can view a case may add documents to it. Changing,
   * archiving or deleting them still takes edit access (#345, loadForChange). A confidential case
   * is the exception (CaseAccess.assertCanContribute): there "Can view" is read-only, and an
   * upload re-runs the case's analysis.
   *
   * 404 when the case can't be opened, so a refusal never reveals whether it exists. A case with
   * no organization is only reachable by its creator (see CaseAccess.ownedByUser), so there's no
   * organization to match it against.
   */
  /** The case and/or consultation an upload names. A consultation's attachments are read into
   * its chat answers just as a case's documents are, so naming one takes what sending a message
   * in it does (ChatSvc.assertConsultationWritable) — before this, any consultationId was taken
   * on trust. */
  static async assertCanUploadTo(scope: WorkspaceScope, userId: string, caseId?: string, consultationId?: string) {
    if (caseId) await DocumentSvc.assertCanUploadToCase(caseId, scope, userId);
    if (consultationId) await ChatSvc.assertConsultationWritable(scope, userId, consultationId);
  }

  /** The organization a new document is filed under. A file attached to a main (case-less)
   * consultation has none — it follows its user, like the consultation does (see
   * Consultation.organizationId) — so joining or leaving an organization can't hide or delete it. */
  private static async organizationFor(scope: WorkspaceScope, caseId?: string, consultationId?: string): Promise<string | null> {
    const organizationId = scope.organizationId;
    if (caseId || !consultationId) return organizationId;
    const consultation = await ChatRepo.findConsultationById(consultationId);
    return consultation && !consultation.caseId ? null : organizationId;
  }

  private static async assertCanUploadToCase(caseId: string, scope: WorkspaceScope, userId: string) {
    const caseRecord = await CaseAccess.assertCanContribute(caseId, userId);
    if (caseRecord.organizationId && caseRecord.organizationId !== scope.organizationId) {
      throw new HttpError("Case not found", 404);
    }
  }

  /** Key branches on whether caseId is known at presign time (ADR 0011): case-scoped when it is,
   * consultation-scoped when only a consultationId (Consultation.id) is known, user-scoped
   * otherwise (e.g. Document Analysis's "No Case" upload). consultationId is only used to build
   * the S3 key here — it isn't persisted on the Document row. The random shortId guards against
   * same-millisecond collisions when multiple files are presigned concurrently for the same
   * case/user (Create Case uploads pending files in a concurrency pool, then confirms in batches). */
  static async presign(
    scope: WorkspaceScope,
    userId: string,
    filename: string,
    contentType: string,
    caseId?: string,
    consultationId?: string,
    fileSize?: number,
    draft?: EvidenceDraftFields,
  ) {
    await DocumentSvc.assertCanUploadTo(scope, userId, caseId, consultationId);
    return DocumentSvc.presignKey(userId, filename, contentType, caseId, consultationId, fileSize, draft);
  }

  /** presign's key-building half, without the case check — so presignMany can check the batch's
   * shared caseId once instead of once per file. */
  private static async presignKey(
    userId: string,
    filename: string,
    contentType: string,
    caseId?: string,
    consultationId?: string,
    fileSize?: number,
    draft?: EvidenceDraftFields,
  ) {
    if (!Number.isSafeInteger(fileSize) || fileSize! < 0) throw new HttpError("fileSize is required", 400);
    const key = DocumentSvc.newUploadKey(userId, filename, caseId, consultationId, !!draft);
    const uploadUrl = await getPresignedUploadUrl(key, contentType, fileSize);
    await prisma.documentUploadGrant.create({ data: {
      ...draft, key, userId, caseId, consultationId, filename, contentType, fileSize: fileSize!, expiresAt: new Date(Date.now() + 3_600_000),
    } });
    return { uploadUrl, key };
  }

  /** A fresh S3 key for an upload, scoped by case, consultation or user (ADR 0011). Folders never
   * appear in keys, so moving or renaming a folder copies no objects. */
  static newUploadKey(userId: string, filename: string, caseId?: string, consultationId?: string, pendingEvidence = false): string {
    const ext = path.extname(filename);
    const prefix = caseId ? `documents/cases/${caseId}` : consultationId ? `documents/consultations/${consultationId}` : `documents/users/${userId}`;
    return `${prefix}/${pendingEvidence ? "pending-evidence/" : ""}${crypto.randomUUID()}${ext.toLowerCase()}`;
  }

  static async presignMany(
    scope: WorkspaceScope,
    userId: string,
    files: { filename: string; contentType: string; fileSize?: number }[],
    caseId?: string,
    consultationId?: string,
  ) {
    // Checked once for the batch's shared caseId/consultationId, not per file.
    await DocumentSvc.assertCanUploadTo(scope, userId, caseId, consultationId);
    return Promise.all(
      files.map((file) =>
        DocumentSvc.presignKey(userId, file.filename, file.contentType, caseId, consultationId, file.fileSize),
      ),
    );
  }

  /** Check ownership before any S3 access, then consume once inside the File creation transaction. */
  static async checkUploads(userId: string, items: { key: string; name: string; fileSize?: number; contentType?: string; folderId?: string | null }[], caseId?: string, consultationId?: string, tx?: Prisma.TransactionClient, evidenceDraftId?: string) {
    for (const item of [...items].sort((a, b) => a.key.localeCompare(b.key))) {
      // folderId must be the one presigned (lawyer uploads); every other path presigns none.
      const where = { key: item.key, userId, evidenceDraftId: evidenceDraftId ?? null, cancelledAt: null, folderId: item.folderId ?? null,
        ...(evidenceDraftId ? { uploadedAt: { not: null } } : {}), caseId: caseId ?? null, consultationId: consultationId ?? null,
        filename: item.name, fileSize: item.fileSize, contentType: item.contentType, expiresAt: { gt: new Date() } };
      const count = !tx ? await prisma.documentUploadGrant.count({ where }) : evidenceDraftId
        ? (await tx.documentUploadGrant.updateMany({ where, data: { cancelledAt: new Date() } })).count
        : (await tx.documentUploadGrant.deleteMany({ where })).count;
      if (count !== 1) throw new HttpError("Upload is unavailable for this user and destination", 400);
    }
  }

  private static async discardConvertedOriginals(original: string[], converted: { key: string }[]) {
    await Promise.all(original.map((key, i) => key === converted[i].key ? undefined : deleteFromS3(key).catch(() =>
      logger.warn("Could not remove original after HEIC conversion"))));
  }

  /** Checks that each uploaded file is what its extension says (the extension alone is trivially
   * faked), refusing the batch at the first one that isn't, and converts HEIC photos to JPEG so
   * they can be read and shown. A converted file replaces the original: new key, `.jpg` name,
   * JPEG type. */
  private static async verifyUploads<T extends { key: string; name: string; contentType?: string; fileSize?: number }>(items: T[]): Promise<T[]> {
    const checked: T[] = [];
    for (const item of items) checked.push(await DocumentSvc.verifyUpload(item));
    return checked;
  }

  /** One file's content check (see verifyUploads). Throws an HttpError naming the file when it is
   * empty (400 EMPTY_FILE), its bytes are missing (409, the apps retry), they don't match its
   * extension, or a HEIC photo can't be converted. */
  private static async verifyUpload<T extends { key: string; name: string; contentType?: string; fileSize?: number }>(item: T): Promise<T> {
    // A 0-byte file (often a cloud placeholder that was never downloaded) uploads fine, but S3
    // refuses any byte range of an empty object (416), which read as "not uploaded yet, retry".
    if (item.fileSize === 0) throw DocumentSvc.emptyFile(item.name);
    let head: Buffer;
    try {
      head = await getObjectHead(item.key, CONTENT_SNIFF_BYTES);
    } catch (err) {
      if ((err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode === 416) throw DocumentSvc.emptyFile(item.name);
      throw new HttpError("Uploaded object is not available. Retry confirmation after upload completes.", 409);
    }
    if (!contentMatchesExtension(item.name, head)) {
      throw new HttpError(
        `${item.name} doesn't look like a real .${extensionOf(item.name)} file. Supported formats: ${ALLOWED_DOCUMENT_EXTENSIONS.join(", ").toUpperCase()}.`,
        400,
      );
    }
    return extensionOf(item.name) === "heic" ? DocumentSvc.convertHeic(item) : item;
  }

  private static emptyFile(name: string) {
    return new HttpError(`${name} is empty. Check that it opens on your device, then upload it again.`, 400, "EMPTY_FILE");
  }

  private static async convertHeic<T extends { key: string; name: string; contentType?: string; fileSize?: number }>(item: T): Promise<T> {
    let jpeg: Buffer;
    try {
      jpeg = await heicToJpeg(await getObjectBuffer(item.key));
    } catch (err) {
      logger.warn("HEIC conversion failed", { key: item.key, err });
      throw new HttpError(`${item.name} couldn't be read as a photo. Try exporting it as a JPEG.`, 400);
    }
    const key = item.key.replace(/.heic$/i, ".jpg");
    await uploadToS3(key, jpeg, "image/jpeg");
    return { ...item, key, name: item.name.replace(/.heic$/i, ".jpg"), contentType: "image/jpeg", fileSize: jpeg.length };
  }

  /** Creates the Document row for a file already uploaded to S3 via the presigned PUT from `presign()`.
   * Extraction/embedding is queued when either caseId or consultationId is given — a bare
   * upload with neither (e.g. Document Analysis's "No Case" flow) stays un-embedded, since nothing
   * will ever query it via chat RAG and there's no reason to pay for that OpenAI call. */
  static async create(
    scope: WorkspaceScope,
    userId: string,
    data: { key: string; name: string; caseId?: string; consultationId?: string; contentType?: string; fileSize?: number },
    draft?: EvidenceDraftFields,
    clientFolder?: { name: string; workspace: ClientWorkspace; caseId: string },
  ) {
    await DocumentSvc.assertCanUploadTo(scope, userId, data.caseId, data.consultationId);
    const organizationId = await DocumentSvc.organizationFor(scope, data.caseId, data.consultationId);
    await DocumentSvc.checkUploads(userId, [data], data.caseId, data.consultationId, undefined, draft?.evidenceDraftId);
    const direct = draft ? undefined : (await DocumentSvc.verifyUploads([data]))[0];
    const doc = await prisma.$transaction(async tx => {
      if (clientFolder) await lockClientFolderCase(tx, clientFolder.workspace, clientFolder.caseId);
      await DocumentSvc.checkUploads(userId, [data], data.caseId, data.consultationId, tx, draft?.evidenceDraftId);
      // Serialize remove/confirm before copying. A still-valid browser PUT can only rewrite the
      // pending key, never the immutable case copy being validated and attached here.
      let verified = direct;
      if (!verified) {
        const key = data.key.replace("/pending-evidence/", "/");
        if (key === data.key) throw new HttpError("Invalid evidence key", 400);
        await copyS3Object(data.key, key);
        [verified] = await DocumentSvc.verifyUploads([{ ...data, key }]);
      }
      const file = await tx.file.create({ data: { filename: verified.name, fileUrl: s3UrlForKey(verified.key), s3Key: verified.key } });
      // The grant row is locked by checkUploads above. A successful concurrent note edit is
      // included, and a later edit sees a consumed grant. Existing drafts have no client note.
      const grant = draft ? await tx.documentUploadGrant.findUniqueOrThrow({ where: { key: data.key }, select: { pendingClientNote: true } }) : null;
      const note = grant?.pendingClientNote;
      const noteFields = note == null ? {} : { clientNote: note || null, clientNoteBy: "CLIENT" as const };
      const {timelineEvents,...documentFields}=draft ?? {};
      // A client upload into a named folder (the old flat-folder flow the mobile app uses): the
      // case's top-level folder of that name, made for it if missing (client upload parity, phase 2).
      const folderId = clientFolder && data.caseId ? await topLevelFolderFor(tx, data.caseId, clientFolder.name, userId) : undefined;
      const created = await DocumentRepo.create(organizationId, userId, { ...documentFields, ...noteFields, ...(clientFolder && { category: clientFolder.name, clientCategorySet: true, folderId }), name: verified.name, fileId: file.id, caseId: data.caseId,
        consultationId: data.consultationId, mimeType: verified.contentType, fileSize: verified.fileSize }, tx);
      if (timelineEvents?.length && data.caseId) await saveEvidenceDates(tx,data.caseId,created.id,timelineEvents);
      if (draft?.evidenceSuggestionId) {
        // The client's choice of file replaces one only the AI matched (fillClientIntake).
        await tx.caseMissingEvidence.updateMany({ where: { id: draft.evidenceSuggestionId, caseId: data.caseId,
          OR: [{ filledByDocumentId: null }, { notes: CLIENT_INTAKE_EVIDENCE_NOTE, filledViaIntake: false }] },
          data: { filledByDocumentId: created.id, filledAt: new Date(), filledViaIntake: true } });
      }
      return created;
    }, { timeout: DOCUMENT_CONFIRM_TX_TIMEOUT_MS });
    if (direct) await DocumentSvc.discardConvertedOriginals([data.key], [direct]);
    if (data.caseId || data.consultationId) DocumentExtractionQueue.enqueue(doc.id);
    return doc;
  }

  /** Bulk variant of `create()` — confirms several files uploaded to S3 in one transaction.
   * Extraction is queued when either caseId or consultationId is given. Per item, `folderId`,
   * `category` and `documentType` are stored as given (the lawyer upload endpoints check the
   * folder first); a folder or category means extraction skips AI categorization. No size limit.
   * All or nothing: one file failing its content check refuses the whole batch (see
   * `createEach` for the per-file variant). */
  static async createMany(
    scope: WorkspaceScope,
    userId: string,
    items: BatchUploadItem[],
    caseId?: string,
    consultationId?: string,
    onCreated?: OnBatchCreated,
  ) {
    await DocumentSvc.assertCanUploadTo(scope, userId, caseId, consultationId);
    const documentOrganizationId = await DocumentSvc.organizationFor(scope, caseId, consultationId);
    await DocumentSvc.checkUploads(userId, items, caseId, consultationId);
    const verified = await DocumentSvc.verifyUploads(items);
    return DocumentSvc.insertVerified(documentOrganizationId, userId, items, verified, caseId, consultationId, onCreated);
  }

  /** Like `createMany`, but each file is checked on its own (#888): the files that pass become
   * documents and the ones that fail their content check come back in `failed`, each with its
   * own reason, instead of refusing the whole batch. A failed file's upload grant is left
   * unused, so the client can release it (POST /lawyer/uploads/cancel). `documents` keeps the
   * order of the passing items. Access, grant and storage checks still apply to the batch. */
  static async createEach(
    scope: WorkspaceScope,
    userId: string,
    items: BatchUploadItem[],
    caseId?: string,
    consultationId?: string,
  ) {
    await DocumentSvc.assertCanUploadTo(scope, userId, caseId, consultationId);
    const documentOrganizationId = await DocumentSvc.organizationFor(scope, caseId, consultationId);
    await DocumentSvc.checkUploads(userId, items, caseId, consultationId);
    const originals: BatchUploadItem[] = [];
    const verified: BatchUploadItem[] = [];
    const failed: FailedUpload[] = [];
    for (const item of items) {
      try {
        verified.push(await DocumentSvc.verifyUpload(item));
        originals.push(item);
      } catch (err) {
        // Only a refusal of this one file; anything else (S3 down, a bug) still fails the batch.
        if (!(err instanceof HttpError) || err.statusCode >= 500) throw err;
        failed.push({ key: item.key, name: item.name, error: err.message });
      }
    }
    if (!originals.length) return { documents: [], failed };
    const documents = await DocumentSvc.insertVerified(documentOrganizationId, userId, originals, verified, caseId, consultationId);
    return { documents, failed };
  }

  /** The transaction shared by `createMany` and `createEach`: consumes each original's grant and
   * creates its File and Document from the verified (possibly HEIC-converted) item at the same
   * position. Only these items' grants are consumed. */
  private static async insertVerified(
    documentOrganizationId: string | null,
    userId: string,
    originals: BatchUploadItem[],
    items: BatchUploadItem[],
    caseId?: string,
    consultationId?: string,
    onCreated?: OnBatchCreated,
  ) {
    const { createdDocuments, files } = await prisma.$transaction(async (tx) => {
      await DocumentSvc.checkUploads(userId, originals, caseId, consultationId, tx);
      const filesToCreate = items.map(item => ({ filename: item.name, fileUrl: s3UrlForKey(item.key), s3Key: item.key }));
      const files = await FilesRepo.createFile(filesToCreate, tx);

      const userDocumentData = files.map((file, i) => ({
        organizationId: documentOrganizationId,
        userId,
        caseId,
        consultationId,
        name: items[i].name,
        fileId: file.id,
        mimeType: items[i].contentType,
        fileSize: items[i].fileSize,
        folderId: items[i].folderId ?? null,
        category: items[i].category,
        documentType: items[i].documentType,
      }));

      const createdDocuments = await DocumentRepo.createManyAndReturn(userDocumentData, tx);
      await onCreated?.(tx, createdDocuments);
      return { createdDocuments, files };
    }, { timeout: DOCUMENT_CONFIRM_TX_TIMEOUT_MS });

    await DocumentSvc.discardConvertedOriginals(originals.map(item => item.key), items);
    if (caseId || consultationId) {
      DocumentExtractionQueue.enqueueMany(createdDocuments.map((doc) => doc.id));
    }

    // createManyAndReturn can't `include` the File relation (see repo note), so fileUrl is
    // merged in here from the same-transaction `files`, which line up positionally with
    // `createdDocuments` since both were built from the same ordered `items` input.
    return Promise.all(
      createdDocuments.map(async (doc, i) => {
        const { s3Key, filename } = files[i];
        return { ...doc, fileUrl: s3Key ? documentFileUrl(s3Key, filename, doc) : null };
      }),
    );
  }

  static async list(scope: WorkspaceScope, userId: string, status?: DocumentStatus) {
    const docs = await DocumentRepo.list(scope, status, userId);
    return Promise.all(docs.map(mapDocumentToDto));
  }

  /** Reads of a case's documents need the case to be one the user can open (#346). */
  static async listByCase(scope: WorkspaceScope, caseId: string, userId: string, status?: DocumentStatus, folderId?: string) {
    await CaseAccess.loadAccessibleCase(caseId, userId);
    const docs = await DocumentRepo.listByCase(scope, caseId, status, folderId);
    return Promise.all(docs.map(mapDocumentToDto));
  }

  static async listByConsultation(scope: WorkspaceScope, consultationId: string, status?: DocumentStatus, userId?: string, folderId?: string) {
    const docs = await DocumentRepo.listByConsultation(scope, consultationId, status, userId, folderId);
    return Promise.all(docs.map(mapDocumentToDto));
  }

  static async getById(id: string, scope: WorkspaceScope, userId: string) {
    const doc = await DocumentSvc.loadForRead(id, scope, userId);
    return mapDocumentToDto(doc);
  }

  /** A document on a case the user can't open (a confidential one, #346) reads as not found. */
  private static async loadForRead(id: string, scope: WorkspaceScope, userId: string) {
    const doc = await DocumentRepo.findById(id, scope, userId);
    if (!doc) throw new HttpError("Document not found", 404);
    if (doc.caseId) {
      await CaseAccess.loadAccessibleCase(doc.caseId, userId).catch(() => {
        throw new HttpError("Document not found", 404);
      });
    }
    return doc;
  }

  /** Plain-text fallback preview for formats the browser has no rich in-app viewer for (legacy
   * .doc, chiefly — see AttachmentPreview on the frontend). Re-runs the same extraction the
   * indexing pipeline uses (document-text-extraction.ts) directly against the S3 bytes rather
   * than reading persisted CaseDocumentChunk rows, so it works immediately after upload without
   * waiting on (or depending on the success of) RAG extraction/chunking. */
  static async getTextPreview(id: string, scope: WorkspaceScope, userId: string) {
    const doc = await DocumentSvc.loadForRead(id, scope, userId);
    if (!doc.file?.s3Key) throw new HttpError("Document has no file", 404);

    const buffer = await getObjectBuffer(doc.file.s3Key);
    try {
      const text = await extractText(buffer, doc.mimeType, doc.name);
      return { text };
    } catch {
      throw new HttpError("Text preview not available for this file type", 400);
    }
  }

  /** A document attached to a case is part of that case, so changing it (update, delete,
   * archive, unarchive) takes the same bar as editing the case itself — CaseAccess.assertCanEdit,
   * see CaseSvc.update (#345). One with no case stays organization-scoped. */
  private static async loadForChange(id: string, scope: WorkspaceScope, actorId: string) {
    const doc = await DocumentRepo.findById(id, scope, actorId);
    if (!doc) throw new HttpError("Document not found", 404);
    if (doc.caseId) await CaseAccess.assertCanEdit(doc.caseId, actorId);
    return doc;
  }

  /** Moving a document into a case adds to that case, so the target needs the same bar as the
   * case it leaves — and must be in this organization, since assertCanEdit alone would accept a
   * grant on another organization's case. */
  static async update(
    id: string,
    scope: WorkspaceScope,
    actorId: string,
    data: { name?: string; caseId?: string | null; consultationId?: string | null; isExhibit?: boolean; folderId?: string | null },
  ) {
    const doc = await DocumentSvc.loadForChange(id, scope, actorId);
    if (data.caseId && data.caseId !== doc.caseId) {
      const target = await CaseAccess.assertCanEdit(data.caseId, actorId);
      if (target.organizationId !== scope.organizationId) throw new HttpError("Case not found or not editable", 404);
    }
    data = await DocumentSvc.withFolder(doc, data);
    const updated = await DocumentRepo.update(id, scope, data, actorId);
    if (!updated) throw new HttpError("Document not found", 404);
    if (data.caseId || data.consultationId) DocumentExtractionQueue.enqueue(id);
  }

  /** Checks a requested folder is in the case (or, for a case-less document, the consultation)
   * the document will be in after this update. A document moved to another case or consultation
   * without naming a folder lands at that one's root, since its old folder isn't there. */
  private static async withFolder<T extends { caseId?: string | null; consultationId?: string | null; folderId?: string | null }>(
    doc: { caseId: string | null; consultationId: string | null },
    data: T,
  ): Promise<T> {
    const caseId = data.caseId !== undefined ? data.caseId : doc.caseId;
    const consultationId = data.consultationId !== undefined ? data.consultationId : doc.consultationId;
    if (data.folderId) {
      const folder = await FolderRepo.findById(data.folderId);
      const fits = !!folder && (folder.caseId ? folder.caseId === caseId : !caseId && folder.consultationId === consultationId);
      if (!fits) throw new HttpError("Folder not found", 404);
      return data;
    }
    if (data.folderId === undefined && (caseId !== doc.caseId || (!caseId && consultationId !== doc.consultationId))) {
      return { ...data, folderId: null };
    }
    return data;
  }

  /** Bulk move into a folder (null = the root) — same per-document path as update(), fanned out
   * with allSettled like archiveMany so one refused id doesn't fail the rest. */
  static async moveMany(ids: string[], folderId: string | null, scope: WorkspaceScope, actorId: string) {
    const results = await Promise.allSettled(ids.map((id) => this.update(id, scope, actorId, { folderId })));
    const succeeded: string[] = [];
    const failed: { id: string; error: string }[] = [];
    results.forEach((result, i) => {
      if (result.status === "fulfilled") succeeded.push(ids[i]);
      else failed.push({ id: ids[i], error: result.reason instanceof Error ? result.reason.message : "Failed to move document" });
    });
    return { succeeded, failed };
  }

  /** Archiving/unarchiving is independent of delete. It moves the document between the Document
   * view's Active/Archived tabs and takes it out of (or back into) chat grounding (see
   * DocumentChunkSvc.relevantChunksForScope's ACTIVE filter). The case's analysis refresh
   * (findings, strategy, contradictions) still reads archived documents; the case mind map follows
   * chat instead and leaves them out, so both schedule the post-upload job, which rebuilds only the
   * map when only the map's document set moved (see runCasePostExtraction). */
  static async archive(id: string, scope: WorkspaceScope, actorId: string) {
    await DocumentSvc.loadForChange(id, scope, actorId);
    const updated = await DocumentRepo.setStatus(id, scope, "ARCHIVED", actorId);
    if (!updated) throw new HttpError("Document not found", 404);
    await OrganizationRepo.writeAudit({ caseId: updated.caseId ?? undefined, actorId, action: "document.archive", payload: { documentId: id } });
    // Without this, chat-wonder's listByDocument/listByCaseOrConsultation callbacks would keep
    // serving this document out of Redis for up to CACHE_TTL_S after it's archived.
    await DocumentChunkSvc.invalidateCacheForDocument(updated);
    await DocumentSvc.scheduleMindMapResync(updated, actorId);
    // Takes it out of the client's document graph (client cases only, fire-and-forget).
    GraphifyEventsSvc.documentArchived(id, updated.caseId);
    return mapDocumentToDto(updated);
  }

  /** The post-upload job for an archived/unarchived case document that's indexed — see archive(). */
  private static async scheduleMindMapResync(doc: { caseId: string | null; ragStatus: string }, actorId: string) {
    if (!doc.caseId || doc.ragStatus !== "READY") return;
    const { scheduleCasePostExtraction } = await import("../queues/case-post-extraction");
    scheduleCasePostExtraction(doc.caseId, actorId);
  }

  static async unarchive(id: string, scope: WorkspaceScope, actorId: string) {
    await DocumentSvc.loadForChange(id, scope, actorId);
    const updated = await DocumentRepo.setStatus(id, scope, "ACTIVE", actorId);
    if (!updated) throw new HttpError("Document not found", 404);
    await OrganizationRepo.writeAudit({ caseId: updated.caseId ?? undefined, actorId, action: "document.unarchive", payload: { documentId: id } });
    // A document restored into an archived folder would stay hidden: restore that folder and the
    // ones above it too (archiving a folder archives everything in it, see FolderSvc.archive).
    if (updated.folderId) await FolderRepo.setStatus((await FolderRepo.path(updated.folderId)).map((f) => f.id), "ACTIVE");
    // Same reasoning as archive() above, in reverse — listByCaseOrConsultation's cached array
    // from while this document was excluded shouldn't linger past the moment it's restored.
    await DocumentChunkSvc.invalidateCacheForDocument(updated);
    await DocumentSvc.scheduleMindMapResync(updated, actorId);
    // Puts an indexed document back in the client's document graph, linked again.
    if (updated.ragStatus === "READY") GraphifyEventsSvc.documentReady(id, updated.caseId);
    return mapDocumentToDto(updated);
  }

  /** Bulk archive from the documents view — same per-document path as archive() (audit row +
   * cache invalidation each), fanned out with allSettled so one missing/already-archived id
   * doesn't fail the whole batch. Mirrors unarchiveMany below. */
  static async archiveMany(ids: string[], scope: WorkspaceScope, actorId: string) {
    const results = await Promise.allSettled(ids.map((id) => this.archive(id, scope, actorId)));
    const succeeded: Awaited<ReturnType<typeof mapDocumentToDto>>[] = [];
    const failed: { id: string; error: string }[] = [];
    results.forEach((result, i) => {
      if (result.status === "fulfilled") succeeded.push(result.value);
      else failed.push({ id: ids[i], error: result.reason instanceof Error ? result.reason.message : "Failed to archive document" });
    });
    return { succeeded, failed };
  }

  /** Bulk "Select All" restore from the Archived documents view — same per-document path as
   * unarchive() (audit row + cache invalidation each), fanned out with allSettled so one missing/
   * already-active id doesn't fail the whole batch the user selected. */
  static async unarchiveMany(ids: string[], scope: WorkspaceScope, actorId: string) {
    const results = await Promise.allSettled(ids.map((id) => this.unarchive(id, scope, actorId)));
    const succeeded: Awaited<ReturnType<typeof mapDocumentToDto>>[] = [];
    const failed: { id: string; error: string }[] = [];
    results.forEach((result, i) => {
      if (result.status === "fulfilled") succeeded.push(result.value);
      else failed.push({ id: ids[i], error: result.reason instanceof Error ? result.reason.message : "Failed to restore document" });
    });
    return { succeeded, failed };
  }

  /** Cascades a Case's own archive into its documents (see CaseSvc.archive) — loops this same
   * archive() over every document under the case, same shape as CaseSvc.delete looping delete()
   * below. Skips documents already ARCHIVED so archiving a case (or one with documents a user
   * already archived by hand) doesn't write redundant audit rows. */
  static async archiveByCase(caseId: string, scope: WorkspaceScope, actorId: string) {
    const docs = await DocumentRepo.listAllByCase(caseId);
    for (const doc of docs) {
      if (doc.status === "ACTIVE") await this.archive(doc.id, scope, actorId);
    }
  }

  /** Cascades a Case's own restore into its documents (see CaseSvc.unarchive) — mirrors
   * archiveByCase above, in reverse, so restoring a case doesn't leave it "active" with documents
   * that are still hidden in the Archived view. Only restores documents this same case-archive
   * cascade would have archived; one a user deliberately archived by hand while the case was
   * already active would, in practice, already be ACTIVE by the time the case gets archived, so
   * this can't distinguish the two today — same limitation archiveByCase already accepts. */
  static async unarchiveByCase(caseId: string, scope: WorkspaceScope, actorId: string) {
    const docs = await DocumentRepo.listAllByCase(caseId);
    for (const doc of docs) {
      if (doc.status === "ARCHIVED") await this.unarchive(doc.id, scope, actorId);
    }
  }

  /** Bulk delete from the documents view — loops delete() over every selected id with
   * allSettled so one missing document doesn't fail the rest of the batch. `succeeded` is the
   * deleted ids, since there's no row left to return. */
  static async deleteMany(ids: string[], scope: WorkspaceScope, userId: string) {
    const results = await Promise.allSettled(ids.map((id) => this.delete(id, scope, userId)));
    const succeeded: string[] = [];
    const failed: { id: string; error: string }[] = [];
    results.forEach((result, i) => {
      if (result.status === "fulfilled") succeeded.push(ids[i]);
      else failed.push({ id: ids[i], error: result.reason instanceof Error ? result.reason.message : "Failed to delete document" });
    });
    return { succeeded, failed };
  }

  /** userId is the authenticated deleter — needed only to attribute an auto-triggered
   * post-extraction refresh (case-post-extraction.ts) to a real actor when a READY, case-scoped
   * document is removed, same as the uploader is used when extraction finishes. */
  static async delete(id: string, scope: WorkspaceScope, userId: string) {
    const doc = await DocumentSvc.loadForChange(id, scope, userId);

    const deleted = await DocumentRepo.delete(id, scope, userId);
    if (!deleted) throw new HttpError("Document not found", 404);
    await AuditSvc.record({
      action: AuditAction.DocumentDeleted,
      actorId: userId,
      caseId: doc.caseId ?? undefined,
      payload: { documentId: id, organizationId: scope.organizationId },
    });

    // The Document row (and its RAG chunks, via cascade) are gone now, but its File row and the
    // S3 object it points at are not touched by DocumentRepo.delete — mark the File FOR_DELETION
    // so a cleanup sweep can find and remove it later instead of it staying orphaned forever.
    if (doc.fileId) await FilesRepo.markForDeletionIfOrphaned(doc.fileId);
    await SecurityAuditSvc.record({
      action: "document.deleted",
      actorId: userId,
      organizationId: scope.organizationId,
      targetType: "document",
      targetId: id,
      targetName: doc.name,
      caseId: doc.caseId ?? null,
      payload: { consultationId: doc.consultationId ?? null, ragStatus: doc.ragStatus },
    });

    if (doc.caseId) await CaseTimelineRepo.detachDocument(id);
    GraphifyEventsSvc.documentDeleted(id, doc.caseId);

    // Only a READY document actually changes the case's READY corpus — deleting a
    // PENDING/FAILED one has nothing for the fingerprint check to see change.
    if (doc.caseId && doc.ragStatus === "READY") {
      const { scheduleCasePostExtraction } = await import("../queues/case-post-extraction");
      scheduleCasePostExtraction(doc.caseId, userId);
    }
  }
}

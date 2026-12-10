import type { DocumentStatus } from "@prisma/client";
import { createHash } from "crypto";
import prisma from "../lib/prisma";
import ClientCaseSvc, { toDocumentDto, type ClientWorkspace } from "./client-case.service";
import DocumentSvc from "./document.service";
import FolderSvc from "./folder.service";
import UploadSvc, { type CompletedPartInput, type LawyerConfirmItem, type LawyerPresignFile } from "./upload.service";
import FolderRepo from "../repositories/folder.repository";
import ClientRequestRepo from "../repositories/client-request.repository";
import { emitToUser } from "../lib/socket";
import { CLIENT_HANDOFF_SOCKET_EVENTS, type EngagementDocumentAddedEvent } from "../types/client-handoff";
import { maskResidentNumbers } from "../utils/kr-resident-number";
import HttpError from "../utils/http-error";
import { firmScope } from "../utils/workspace";

/** A folder path from a folder upload, as FolderSvc reads it: "Evidence/2024". */
const normalizePath = (path: string) => path.split(/[/\\]+/).map((s) => s.trim()).filter(Boolean).join("/");

type ConfirmIntent = { key: string; caseId?: string; consultationId?: string };
type DocumentDto = ReturnType<typeof toDocumentDto>;
type StoredDto = Omit<DocumentDto, "createdAt" | "uploadedAt"> & { createdAt: string; uploadedAt: string };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/**
 * The client app's uploads and folders (client upload parity plan, phase 1): the same pipeline
 * (UploadSvc) and nested folders (FolderSvc) as the lawyer app, with no size limit. Every call
 * first checks the case is the client's own (ClientCaseSvc.load); the shared services then run in
 * the client's personal workspace, which CaseAccess already treats as theirs. Folder names are
 * masked for resident numbers on KR, as client folder names always were.
 */
export default class ClientUploadSvc {
  private static scope(workspace: ClientWorkspace) {
    return firmScope(workspace.id);
  }

  private static mask(workspace: ClientWorkspace, name: string) {
    return maskResidentNumbers(name.trim(), workspace.tenantCode);
  }

  /** The folder, checked to be in this client case (404 otherwise, as for any id they can't reach). */
  private static async folderInCase(caseId: string, folderId: string) {
    const folder = await FolderRepo.findById(folderId);
    if (!folder || folder.caseId !== caseId) throw new HttpError("Folder not found", 404);
    return folder;
  }

  // ── Uploads ──────────────────────────────────────────────────────────────────────────────────

  static async presign(workspace: ClientWorkspace, userId: string, caseId: string, files: LawyerPresignFile[]) {
    await ClientCaseSvc.load(workspace, caseId);
    return UploadSvc.presign(ClientUploadSvc.scope(workspace), userId, files, caseId);
  }

  static async completeMultipart(workspace: ClientWorkspace, userId: string, caseId: string, key: string, uploadId: string, parts: CompletedPartInput[]) {
    await ClientCaseSvc.load(workspace, caseId);
    await UploadSvc.completeMultipart(userId, key, uploadId, parts);
  }

  static async cancel(workspace: ClientWorkspace, userId: string, caseId: string, items: { key: string; uploadId?: string }[]) {
    await ClientCaseSvc.load(workspace, caseId);
    return UploadSvc.cancel(userId, items);
  }

  /** Files already in S3 become documents on the case. Like a single upload (ClientCaseSvc.addDocument),
   * an engaged lawyer is told about each one. */
  static async confirm(workspace: ClientWorkspace, userId: string, caseId: string, items: LawyerConfirmItem[], intent?: ConfirmIntent) {
    await ClientCaseSvc.load(workspace, caseId);
    const named = items.map((item) => (item.category ? { ...item, category: ClientUploadSvc.mask(workspace, item.category) } : item));
    const scope = ClientUploadSvc.scope(workspace);
    let docs: Awaited<ReturnType<typeof UploadSvc.confirm>>;
    if (intent) {
      // Hash the validated inputs before tenant display masking. Preserve item order and
      // canonicalize field order and the two representations of the root folder.
      const orderedItems = items.map(item => [
        item.key, item.name, item.contentType, item.fileSize, item.folderId ?? null, item.category, item.documentType,
      ]);
      const inputHash = digest(JSON.stringify([intent.caseId, intent.consultationId, orderedItems]));
      const identity = { caseId, workspaceId: workspace.id, clientId: userId, keyHash: digest(intent.key) };
      const replay = async () => {
        const receipt = await prisma.clientUploadReceipt.findUnique({ where: { caseId_workspaceId_clientId_keyHash: identity } });
        if (!receipt) return null;
        const currentCase = await ClientCaseSvc.load(workspace, caseId);
        await DocumentSvc.assertCanUploadTo(scope, userId, caseId);
        if (receipt.inputHash !== inputHash) throw new HttpError("This upload has different contents.", 409, "IDEMPOTENCY_CONFLICT");
        await UploadSvc.assertFoldersFit(items.map(i => i.folderId), caseId);
        const response = receipt.response as StoredDto[];
        const visibleIds = new Set(currentCase.documents.map(doc => doc.id));
        if (response.some(doc => !visibleIds.has(doc.id))) throw new HttpError("Document not found", 404);
        return response.map(d => ({ ...d, createdAt: new Date(d.createdAt), uploadedAt: new Date(d.uploadedAt) }));
      };
      const prior = await replay();
      if (prior) return prior;
      await UploadSvc.assertFoldersFit(named.map(i => i.folderId), caseId);
      try {
        docs = await DocumentSvc.createMany(scope, userId, named, caseId, undefined, async (tx, created) => {
          const response = created.map(doc => {
            const dto = toDocumentDto(doc, workspace.tenantCode);
            return { ...dto, uploadedAt: dto.uploadedAt.toISOString(), createdAt: dto.createdAt.toISOString() };
          });
          await tx.clientUploadReceipt.create({ data: { ...identity, inputHash, response } });
        });
      } catch (error) {
        // A concurrent commit can consume the grants during preflight or win the unique
        // receipt insert. Its receipt is visible as soon as either database write loses.
        const winner = await replay();
        if (winner) return winner;
        throw error;
      }
    } else {
      docs = await UploadSvc.confirm(scope, userId, named, caseId);
    }
    const engaged = await ClientRequestRepo.findEngagedLawyerForCase(caseId);
    if (engaged) {
      for (const doc of docs) {
        const event: EngagementDocumentAddedEvent = {
          requestId: engaged.requestId,
          caseId,
          documentId: doc.id,
          filename: doc.name,
          submittedBy: engaged.client,
          submittedAt: doc.createdAt.toISOString(),
        };
        emitToUser(engaged.lawyerId, CLIENT_HANDOFF_SOCKET_EVENTS.ENGAGEMENT_DOCUMENT_ADDED, event);
      }
    }
    return docs.map((doc) => toDocumentDto(doc, workspace.tenantCode));
  }

  // ── Folders ──────────────────────────────────────────────────────────────────────────────────

  static async listFolders(workspace: ClientWorkspace, userId: string, caseId: string, parentId: string, status: DocumentStatus) {
    await ClientCaseSvc.load(workspace, caseId);
    return FolderSvc.list(ClientUploadSvc.scope(workspace), userId, { caseId, parentId, status });
  }

  static async listArchivedFolders(workspace: ClientWorkspace, userId: string, caseId: string) {
    await ClientCaseSvc.load(workspace, caseId);
    return FolderSvc.listArchived(ClientUploadSvc.scope(workspace), userId, { caseId });
  }

  static async folderPath(workspace: ClientWorkspace, userId: string, caseId: string, folderId: string) {
    await ClientCaseSvc.load(workspace, caseId);
    await ClientUploadSvc.folderInCase(caseId, folderId);
    return FolderSvc.path(ClientUploadSvc.scope(workspace), userId, folderId);
  }

  static async createFolder(workspace: ClientWorkspace, userId: string, caseId: string, name: string, parentId: string | null) {
    await ClientCaseSvc.load(workspace, caseId);
    return FolderSvc.create(ClientUploadSvc.scope(workspace), userId, { caseId, parentId, name: ClientUploadSvc.mask(workspace, name) });
  }

  /** A folder upload's tree. The returned map is keyed by the paths as the client sent them, even
   * where masking changed a name, so the app can file each document by its own path. */
  static async createFolderTree(workspace: ClientWorkspace, userId: string, caseId: string, paths: string[], parentId: string | null) {
    await ClientCaseSvc.load(workspace, caseId);
    const masked = paths.map((p) => normalizePath(p).split("/").map((s) => ClientUploadSvc.mask(workspace, s)).join("/"));
    const { folders } = await FolderSvc.createTree(ClientUploadSvc.scope(workspace), userId, { caseId, parentId, paths: masked });
    const byOriginal: Record<string, string> = {};
    paths.forEach((p, i) => {
      // Every prefix too, so a client looking up "Evidence" for a file in Evidence/ finds it.
      const original = normalizePath(p).split("/");
      const hidden = masked[i]!.split("/");
      for (let n = 1; n <= original.length; n += 1) {
        const id = folders[hidden.slice(0, n).join("/")];
        if (id) byOriginal[original.slice(0, n).join("/")] = id;
      }
    });
    return { folders: byOriginal };
  }

  static async updateFolder(workspace: ClientWorkspace, userId: string, caseId: string, folderId: string, data: { name?: string; parentId?: string | null }) {
    await ClientCaseSvc.load(workspace, caseId);
    await ClientUploadSvc.folderInCase(caseId, folderId);
    if (data.parentId) await ClientUploadSvc.folderInCase(caseId, data.parentId);
    return FolderSvc.update(ClientUploadSvc.scope(workspace), userId, folderId, {
      ...data,
      ...(data.name !== undefined ? { name: ClientUploadSvc.mask(workspace, data.name) } : {}),
    });
  }

  static async archiveFolder(workspace: ClientWorkspace, userId: string, caseId: string, folderId: string) {
    await ClientCaseSvc.load(workspace, caseId);
    await ClientUploadSvc.folderInCase(caseId, folderId);
    return FolderSvc.archive(ClientUploadSvc.scope(workspace), userId, folderId);
  }

  static async unarchiveFolder(workspace: ClientWorkspace, userId: string, caseId: string, folderId: string) {
    await ClientCaseSvc.load(workspace, caseId);
    await ClientUploadSvc.folderInCase(caseId, folderId);
    return FolderSvc.unarchive(ClientUploadSvc.scope(workspace), userId, folderId);
  }

  /** Deletes an archived folder and everything in it (409 FOLDER_NOT_ARCHIVED otherwise). */
  static async deleteFolder(workspace: ClientWorkspace, userId: string, caseId: string, folderId: string) {
    await ClientCaseSvc.load(workspace, caseId);
    await ClientUploadSvc.folderInCase(caseId, folderId);
    await FolderSvc.remove(ClientUploadSvc.scope(workspace), userId, folderId);
  }

  /** Moves documents of this case into a folder of it (null = the top level). Ids that aren't on this
   * case come back as failed, like any id the client can't reach. */
  static async moveDocuments(workspace: ClientWorkspace, userId: string, caseId: string, ids: string[], folderId: string | null) {
    await ClientCaseSvc.load(workspace, caseId);
    if (folderId) await ClientUploadSvc.folderInCase(caseId, folderId);
    const onCase = new Set(
      (await prisma.document.findMany({ where: { id: { in: ids }, caseId }, select: { id: true } })).map((d) => d.id),
    );
    const result = await DocumentSvc.moveMany(ids.filter((id) => onCase.has(id)), folderId, ClientUploadSvc.scope(workspace), userId);
    return { ...result, failed: [...result.failed, ...ids.filter((id) => !onCase.has(id)).map((id) => ({ id, error: "Document not found" }))] };
  }
}

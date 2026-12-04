import type { DocumentStatus, Folder } from "@prisma/client";
import prisma from "../lib/prisma";
import FolderRepo, { type FolderOwner } from "../repositories/folder.repository";
import ChatSvc from "./chat.service";
import DocumentSvc from "./document.service";
import CaseAccess from "../utils/case-access";
import HttpError from "../utils/http-error";
import { BULK_ACTION_MAX, FOLDER_MAX_DEPTH, FOLDER_NAME_MAX_LENGTH } from "../constants";
import { folderName } from "../validation/folder.validation";
import type { WorkspaceScope } from "../utils/workspace";

/** What a caller needs to do in a folder's case or consultation:
 * - read: open it (CaseAccess.loadAccessibleCase / ChatSvc.assertConsultationAccess);
 * - contribute: what uploading needs — create, rename and move folders (CaseAccess.assertCanContribute /
 *   ChatSvc.assertConsultationWritable);
 * - edit: what archiving or deleting a document needs (CaseAccess.assertCanEdit), since archiving or
 *   deleting a folder does that to every document in it. */
type Access = "read" | "contribute" | "edit";

const ownerOf = (folder: Pick<Folder, "caseId" | "consultationId">): FolderOwner => ({
  caseId: folder.caseId,
  consultationId: folder.caseId ? null : folder.consultationId,
});

const sameOwner = (a: FolderOwner, b: FolderOwner) =>
  a.caseId ? a.caseId === b.caseId : !b.caseId && a.consultationId === b.consultationId;

/** A path from a folder upload ("Evidence/2024", "\\Evidence\\2024\\") as its folder names. */
function pathSegments(path: string): string[] {
  const segments = path.split(/[/\\]+/).map((s) => s.trim()).filter(Boolean);
  for (const segment of segments) {
    const { error } = folderName.validate(segment);
    if (error) throw new HttpError(`"${path}" isn't a valid folder path: ${error.message}`, 400, "INVALID_FOLDER_PATH");
  }
  if (!segments.length) throw new HttpError(`"${path}" isn't a valid folder path`, 400, "INVALID_FOLDER_PATH");
  return segments;
}

/**
 * Nested folders of case and consultation documents (folder upload plan, phase 1). A folder is in
 * exactly one case or consultation; who may do what follows the documents in it (see Access).
 * Duplicate names are allowed, like Drive, except that the AI keeps one top-level folder per
 * category (FolderOrigin AI, see fileByCategory).
 */
export default class FolderSvc {
  /** Checks the caller may act on this case or consultation from this workspace. 404 when they
   * can't open it, so a refusal never says whether it exists. */
  static async authorize(scope: WorkspaceScope, userId: string, owner: FolderOwner, access: Access) {
    if (owner.caseId) {
      const record =
        access === "read"
          ? await CaseAccess.loadAccessibleCase(owner.caseId, userId)
          : access === "contribute"
            ? await CaseAccess.assertCanContribute(owner.caseId, userId)
            : await CaseAccess.assertCanEdit(owner.caseId, userId);
      if (record.organizationId && record.organizationId !== scope.organizationId) {
        throw new HttpError("Case not found", 404);
      }
      return;
    }
    if (!owner.consultationId) throw new HttpError("caseId or consultationId is required", 400);
    if (access === "read") await ChatSvc.assertConsultationAccess(scope, userId, owner.consultationId);
    else await ChatSvc.assertConsultationWritable(scope, userId, owner.consultationId);
  }

  /** The folder, checked the caller may act on it. */
  private static async load(scope: WorkspaceScope, userId: string, id: string, access: Access) {
    const folder = await FolderRepo.findById(id);
    if (!folder) throw new HttpError("Folder not found", 404);
    await FolderSvc.authorize(scope, userId, ownerOf(folder), access);
    return folder;
  }

  /** A parent named by id must be in the same case or consultation. */
  private static async loadParent(parentId: string, owner: FolderOwner) {
    const parent = await FolderRepo.findById(parentId);
    if (!parent || !sameOwner(ownerOf(parent), owner)) throw new HttpError("Parent folder not found", 404);
    return parent;
  }

  private static async depthOf(folderId: string | null): Promise<number> {
    return folderId ? (await FolderRepo.path(folderId)).length : 0;
  }

  static async list(
    scope: WorkspaceScope,
    userId: string,
    query: { caseId?: string; consultationId?: string; parentId: string; status: DocumentStatus },
  ) {
    const owner: FolderOwner = { caseId: query.caseId ?? null, consultationId: query.caseId ? null : (query.consultationId ?? null) };
    await FolderSvc.authorize(scope, userId, owner, "read");
    const parentId = query.parentId === "root" ? null : query.parentId;
    if (parentId) await FolderSvc.loadParent(parentId, owner);
    return FolderRepo.listChildren(owner, parentId, query.status);
  }

  /** The Archived view's folders (archived ones whose parent isn't archived). */
  static async listArchived(scope: WorkspaceScope, userId: string, query: { caseId?: string; consultationId?: string }) {
    const owner: FolderOwner = { caseId: query.caseId ?? null, consultationId: query.caseId ? null : (query.consultationId ?? null) };
    await FolderSvc.authorize(scope, userId, owner, "read");
    return FolderRepo.listArchivedRoots(owner);
  }

  /** The folder and its ancestors, top level first: the breadcrumb. */
  static async path(scope: WorkspaceScope, userId: string, id: string) {
    await FolderSvc.load(scope, userId, id, "read");
    return FolderRepo.path(id);
  }

  /** "New folder": an empty folder, named as given even when a sibling has the same name. */
  static async create(
    scope: WorkspaceScope,
    userId: string,
    data: { name: string; parentId?: string | null; caseId?: string; consultationId?: string },
  ) {
    const owner: FolderOwner = { caseId: data.caseId ?? null, consultationId: data.caseId ? null : (data.consultationId ?? null) };
    await FolderSvc.authorize(scope, userId, owner, "contribute");
    const parentId = data.parentId ?? null;
    if (parentId) await FolderSvc.loadParent(parentId, owner);
    if ((await FolderSvc.depthOf(parentId)) + 1 > FOLDER_MAX_DEPTH) {
      throw new HttpError(`Folders can be nested at most ${FOLDER_MAX_DEPTH} deep`, 400, "FOLDER_TOO_DEEP");
    }
    return FolderRepo.create({ ...owner, name: data.name, origin: "USER", parentId, createdById: userId });
  }

  /** A folder upload's directory tree, created under `parentId` (or the top level) in one
   * transaction. Every folder is new and keeps its uploaded name, even when one with that name
   * already exists there (decided: no merging). Returns each normalized path's folder id, so the
   * upload can file every document by its relative path. */
  static async createTree(
    scope: WorkspaceScope,
    userId: string,
    data: { paths: string[]; parentId?: string | null; caseId?: string; consultationId?: string },
  ): Promise<{ folders: Record<string, string> }> {
    const owner: FolderOwner = { caseId: data.caseId ?? null, consultationId: data.caseId ? null : (data.consultationId ?? null) };
    await FolderSvc.authorize(scope, userId, owner, "contribute");
    const parentId = data.parentId ?? null;
    if (parentId) await FolderSvc.loadParent(parentId, owner);
    const baseDepth = await FolderSvc.depthOf(parentId);

    // Every prefix of every path, so "A/B/C" alone also creates "A" and "A/B".
    const prefixes = new Map<string, string[]>();
    for (const path of data.paths) {
      const segments = pathSegments(path);
      if (baseDepth + segments.length > FOLDER_MAX_DEPTH) {
        throw new HttpError(`"${path}" would nest folders more than ${FOLDER_MAX_DEPTH} deep`, 400, "FOLDER_TOO_DEEP");
      }
      for (let i = 1; i <= segments.length; i += 1) prefixes.set(segments.slice(0, i).join("/"), segments.slice(0, i));
    }

    const ids = new Map<string, string>();
    const levels: Array<Array<{ path: string; segments: string[] }>> = [];
    for (const [path, segments] of prefixes) {
      ids.set(path, FolderRepo.newId());
      (levels[segments.length - 1] ??= []).push({ path, segments });
    }

    await prisma.$transaction(async (tx) => {
      // Level by level: a folder's parent row must exist before it is inserted.
      for (const level of levels) {
        await FolderRepo.createMany(
          level.map(({ path, segments }) => ({
            ...owner,
            id: ids.get(path)!,
            name: segments[segments.length - 1]!.slice(0, FOLDER_NAME_MAX_LENGTH),
            origin: "UPLOAD" as const,
            parentId: segments.length === 1 ? parentId : ids.get(segments.slice(0, -1).join("/"))!,
            createdById: userId,
          })),
          tx,
        );
      }
    });
    return { folders: Object.fromEntries(ids) };
  }

  /** Rename and/or move. A folder the AI made becomes the user's once they rename or move it, so
   * the AI files later documents of that category into a fresh AI folder, not this one. */
  static async update(scope: WorkspaceScope, userId: string, id: string, data: { name?: string; parentId?: string | null }) {
    const folder = await FolderSvc.load(scope, userId, id, "contribute");
    const changes: { name?: string; parentId?: string | null; origin?: "USER" } = {};
    if (data.name !== undefined && data.name !== folder.name) changes.name = data.name;

    if (data.parentId !== undefined && data.parentId !== folder.parentId) {
      if (data.parentId) {
        await FolderSvc.loadParent(data.parentId, ownerOf(folder));
        if ((await FolderRepo.subtreeIds(id)).includes(data.parentId)) {
          throw new HttpError("A folder can't be moved into itself", 400, "FOLDER_MOVE_CYCLE");
        }
      }
      if ((await FolderSvc.depthOf(data.parentId)) + (await FolderRepo.height(id)) > FOLDER_MAX_DEPTH) {
        throw new HttpError(`Folders can be nested at most ${FOLDER_MAX_DEPTH} deep`, 400, "FOLDER_TOO_DEEP");
      }
      changes.parentId = data.parentId;
    }

    if (!Object.keys(changes).length) return folder;
    if (folder.origin === "AI") changes.origin = "USER";
    return FolderRepo.update(id, changes);
  }

  /** Archives the folder, its subfolders and every active document in them, each document through
   * DocumentSvc.archive (audit row, chat cache, mind map), BULK_ACTION_MAX at a time. */
  static async archive(scope: WorkspaceScope, userId: string, id: string) {
    await FolderSvc.load(scope, userId, id, "edit");
    const folderIds = await FolderRepo.subtreeIds(id);
    const documents = await prisma.document.findMany({ where: { folderId: { in: folderIds }, status: "ACTIVE" }, select: { id: true } });
    const failed = await FolderSvc.forEachChunk(documents.map((d) => d.id), (ids) => DocumentSvc.archiveMany(ids, scope, userId));
    await FolderRepo.setStatus(folderIds, "ARCHIVED");
    return { archivedFolders: folderIds.length, failed };
  }

  /** Restores the folder, its subfolders and their archived documents, and any archived ancestor,
   * so the restored folder is reachable again. */
  static async unarchive(scope: WorkspaceScope, userId: string, id: string) {
    await FolderSvc.load(scope, userId, id, "edit");
    const folderIds = await FolderRepo.subtreeIds(id);
    const ancestorIds = (await FolderRepo.path(id)).map((f) => f.id);
    await FolderRepo.setStatus([...new Set([...ancestorIds, ...folderIds])], "ACTIVE");
    const documents = await prisma.document.findMany({ where: { folderId: { in: folderIds }, status: "ARCHIVED" }, select: { id: true } });
    const failed = await FolderSvc.forEachChunk(documents.map((d) => d.id), (ids) => DocumentSvc.unarchiveMany(ids, scope, userId));
    return { restoredFolders: folderIds.length, failed };
  }

  /** Deletes an archived folder, its subfolders and every document in them — like a file, a folder
   * must be archived first (409 FOLDER_NOT_ARCHIVED). Documents go one by one through
   * DocumentSvc.delete, so their audit rows and S3 cleanup still happen. If any document can't be
   * deleted, the folders stay (409) so nothing is left half-gone without saying so. */
  static async remove(scope: WorkspaceScope, userId: string, id: string) {
    const folder = await FolderSvc.load(scope, userId, id, "edit");
    if (folder.status !== "ARCHIVED") {
      throw new HttpError("Archive the folder before deleting it", 409, "FOLDER_NOT_ARCHIVED");
    }
    const folderIds = await FolderRepo.subtreeIds(id);
    const documentIds = await FolderRepo.documentIdsIn(folderIds);
    const failed = await FolderSvc.forEachChunk(documentIds, (ids) => DocumentSvc.deleteMany(ids, scope, userId));
    if (failed.length) {
      throw new HttpError(`${failed.length} document(s) in this folder couldn't be deleted`, 409, "FOLDER_DELETE_INCOMPLETE", { failed });
    }
    await FolderRepo.delete(id);
  }

  private static async forEachChunk(
    ids: string[],
    run: (ids: string[]) => Promise<{ failed: { id: string; error: string }[] }>,
  ): Promise<{ id: string; error: string }[]> {
    const failed: { id: string; error: string }[] = [];
    for (let i = 0; i < ids.length; i += BULK_ACTION_MAX) failed.push(...(await run(ids.slice(i, i + BULK_ACTION_MAX))).failed);
    return failed;
  }

  /** After extraction: files a document that has no folder into the top-level AI folder for its
   * category, creating that folder on first use. Only AI folders are ever used, so an uploaded or
   * user-made folder with the same name is never filled by the AI. A document the user moved in
   * the meantime stays where they put it (FolderRepo.fileIfUnfiled). Returns the folder it was
   * filed into, or null. */
  static async fileByCategory(
    doc: { id: string; userId: string; caseId: string | null; consultationId: string | null; folderId?: string | null },
    category: string | null | undefined,
  ): Promise<string | null> {
    const name = category?.trim().slice(0, FOLDER_NAME_MAX_LENGTH);
    if (!name || doc.folderId) return null;
    const owner: FolderOwner | null = doc.caseId
      ? { caseId: doc.caseId, consultationId: null }
      : doc.consultationId
        ? { caseId: null, consultationId: doc.consultationId }
        : null;
    if (!owner) return null;
    const folderId = await FolderRepo.findOrCreateAiFolder(owner, name, doc.userId);
    const folder = await FolderRepo.findById(folderId);
    // An archived AI folder would hide a fresh document; leave it at the root instead.
    if (folder?.status !== "ACTIVE") return null;
    return (await FolderRepo.fileIfUnfiled(doc.id, folderId)) ? folderId : null;
  }
}

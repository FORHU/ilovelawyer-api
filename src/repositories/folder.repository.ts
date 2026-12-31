import { randomUUID } from "crypto";
import { DocumentStatus, FolderOrigin, Prisma } from "@prisma/client";
import prisma from "../lib/prisma";

type DbClient = Prisma.TransactionClient | typeof prisma;

/** Where a folder lives: exactly one of the two is set. */
export interface FolderOwner {
  caseId: string | null;
  consultationId: string | null;
}

export interface FolderSummary {
  id: string;
  name: string;
  origin: FolderOrigin;
  parentId: string | null;
  caseId: string | null;
  consultationId: string | null;
  status: DocumentStatus;
  createdAt: Date;
  updatedAt: Date;
  /** Documents in this folder and every folder under it, with the listed status. */
  documentCount: number;
  /** Bytes of those documents (Document.fileSize; unknown sizes count as 0). */
  totalBytes: number;
}

const ownerWhere = (owner: FolderOwner): Prisma.FolderWhereInput =>
  owner.caseId ? { caseId: owner.caseId } : { consultationId: owner.consultationId, caseId: null };

export default class FolderRepo {
  static async findById(id: string, db: DbClient = prisma) {
    return db.folder.findUnique({ where: { id } });
  }

  /** One level of folders under `parentId` (null = the top level), each with its subtree's
   * document count and bytes, in one query. */
  static async listChildren(owner: FolderOwner, parentId: string | null, status: DocumentStatus): Promise<FolderSummary[]> {
    const folders = await prisma.folder.findMany({
      where: { ...ownerWhere(owner), parentId, status },
      orderBy: [{ name: "asc" }, { createdAt: "asc" }],
    });
    return FolderRepo.withTotals(folders, status);
  }

  /** The Archived view's folders: every archived folder whose parent isn't archived (an archived
   * folder's archived subfolders go with it), each with its archived files' count and size and the
   * ids of its whole subtree — the files filed anywhere in it are shown as part of the folder. */
  static async listArchivedRoots(owner: FolderOwner): Promise<Array<FolderSummary & { folderIds: string[] }>> {
    const folders = await prisma.folder.findMany({
      where: { ...ownerWhere(owner), status: "ARCHIVED", OR: [{ parentId: null }, { parent: { status: "ACTIVE" } }] },
      orderBy: [{ name: "asc" }, { createdAt: "asc" }],
    });
    return FolderRepo.withTotals(folders, "ARCHIVED");
  }

  /** Each folder's subtree: its document count and bytes (documents with `status`) and folder ids. */
  private static async withTotals<F extends { id: string }>(folders: F[], status: DocumentStatus) {
    if (!folders.length) return [];
    const rows = await prisma.$queryRaw<Array<{ rootId: string; documentCount: bigint; totalBytes: bigint; folderIds: string[] }>>`
      WITH RECURSIVE tree AS (
        SELECT f.id, f.id AS "rootId" FROM "Folder" f WHERE f.id IN (${Prisma.join(folders.map((f) => f.id))})
        UNION ALL
        SELECT c.id, t."rootId" FROM "Folder" c JOIN tree t ON c."parentId" = t.id
      )
      SELECT t."rootId", COUNT(d.id)::bigint AS "documentCount", COALESCE(SUM(d."fileSize"), 0)::bigint AS "totalBytes",
        ARRAY_AGG(DISTINCT t.id) AS "folderIds"
      FROM tree t LEFT JOIN "Document" d ON d."folderId" = t.id AND d.status = ${status}::"DocumentStatus"
      GROUP BY t."rootId"`;
    const totals = new Map(rows.map((r) => [r.rootId, r]));
    return folders.map((folder) => ({
      ...folder,
      documentCount: Number(totals.get(folder.id)?.documentCount ?? 0),
      totalBytes: Number(totals.get(folder.id)?.totalBytes ?? 0),
      folderIds: totals.get(folder.id)?.folderIds ?? [folder.id],
    }));
  }

  /** The folder and its ancestors, top level first. */
  static async path(id: string, db: DbClient = prisma) {
    const rows = await db.$queryRaw<Array<{ id: string; name: string; parentId: string | null; depth: number }>>`
      WITH RECURSIVE up AS (
        SELECT f.id, f.name, f."parentId", 0 AS depth FROM "Folder" f WHERE f.id = ${id}
        UNION ALL
        SELECT p.id, p.name, p."parentId", up.depth + 1 FROM "Folder" p JOIN up ON p.id = up."parentId"
      )
      SELECT id, name, "parentId", depth FROM up ORDER BY depth DESC`;
    return rows.map(({ id: folderId, name, parentId }) => ({ id: folderId, name, parentId }));
  }

  /** Ids of the folder and every folder under it. */
  static async subtreeIds(id: string, db: DbClient = prisma): Promise<string[]> {
    const rows = await db.$queryRaw<Array<{ id: string }>>`
      WITH RECURSIVE down AS (
        SELECT f.id FROM "Folder" f WHERE f.id = ${id}
        UNION ALL
        SELECT c.id FROM "Folder" c JOIN down ON c."parentId" = down.id
      )
      SELECT id FROM down`;
    return rows.map((r) => r.id);
  }

  /** Levels below the folder, counting the folder itself as 1 (a folder with no subfolders = 1). */
  static async height(id: string, db: DbClient = prisma): Promise<number> {
    const rows = await db.$queryRaw<Array<{ height: number }>>`
      WITH RECURSIVE down AS (
        SELECT f.id, 1 AS level FROM "Folder" f WHERE f.id = ${id}
        UNION ALL
        SELECT c.id, down.level + 1 FROM "Folder" c JOIN down ON c."parentId" = down.id
      )
      SELECT MAX(level)::int AS height FROM down`;
    return rows[0]?.height ?? 1;
  }

  static async create(
    data: { name: string; origin: FolderOrigin; parentId: string | null; createdById: string } & FolderOwner,
    db: DbClient = prisma,
  ) {
    return db.folder.create({ data });
  }

  /** Creates many folders at once with ids chosen up front, so a whole uploaded tree can be
   * inserted level by level in one transaction. */
  static async createMany(
    rows: Array<{ id: string; name: string; origin: FolderOrigin; parentId: string | null; createdById: string } & FolderOwner>,
    db: DbClient = prisma,
  ) {
    if (rows.length) await db.folder.createMany({ data: rows });
  }

  static newId(): string {
    return randomUUID();
  }

  static async update(id: string, data: Prisma.FolderUncheckedUpdateInput, db: DbClient = prisma) {
    return db.folder.update({ where: { id }, data });
  }

  static async setStatus(ids: string[], status: DocumentStatus, db: DbClient = prisma) {
    if (ids.length) await db.folder.updateMany({ where: { id: { in: ids } }, data: { status } });
  }

  static async delete(id: string, db: DbClient = prisma) {
    // Subfolders go with it (parentId ON DELETE CASCADE); documents still in them fall back to
    // the root (Document.folderId ON DELETE SET NULL), though FolderSvc deletes those first.
    await db.folder.deleteMany({ where: { id } });
  }

  /** The documents filed anywhere in these folders, any status. */
  static async documentIdsIn(folderIds: string[], db: DbClient = prisma): Promise<string[]> {
    if (!folderIds.length) return [];
    const docs = await db.document.findMany({ where: { folderId: { in: folderIds } }, select: { id: true } });
    return docs.map((d) => d.id);
  }

  /** The top-level AI folder for a category, created when it doesn't exist yet. Several documents
   * finishing at once can return the same new category, so this inserts with ON CONFLICT DO
   * NOTHING against the partial unique index and then reads the row that won. */
  /** The names of the owner's active top-level AI folders, oldest first: the AI is shown them when
   * it labels a new document, so a document of a kind that already has a folder goes into it
   * instead of a folder of its own (#929). */
  static async listAiFolderNames(owner: FolderOwner, limit = 30): Promise<string[]> {
    const folders = await prisma.folder.findMany({
      where: { ...ownerWhere(owner), origin: "AI", parentId: null, status: "ACTIVE" },
      orderBy: { createdAt: "asc" },
      select: { name: true },
      take: limit,
    });
    return folders.map((f) => f.name);
  }

  static async findOrCreateAiFolder(owner: FolderOwner, name: string, createdById: string): Promise<string> {
    const id = randomUUID();
    if (owner.caseId) {
      await prisma.$executeRaw`
        INSERT INTO "Folder" ("id", "name", "origin", "caseId", "createdById", "updatedAt")
        VALUES (${id}, ${name}, 'AI', ${owner.caseId}, ${createdById}, CURRENT_TIMESTAMP)
        ON CONFLICT ("caseId", lower("name")) WHERE "origin" = 'AI' AND "parentId" IS NULL AND "caseId" IS NOT NULL
        DO NOTHING`;
    } else {
      await prisma.$executeRaw`
        INSERT INTO "Folder" ("id", "name", "origin", "consultationId", "createdById", "updatedAt")
        VALUES (${id}, ${name}, 'AI', ${owner.consultationId}, ${createdById}, CURRENT_TIMESTAMP)
        ON CONFLICT ("consultationId", lower("name")) WHERE "origin" = 'AI' AND "parentId" IS NULL AND "consultationId" IS NOT NULL
        DO NOTHING`;
    }
    const rows = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "Folder"
      WHERE "origin" = 'AI' AND "parentId" IS NULL AND lower("name") = lower(${name})
        AND ${owner.caseId ? Prisma.sql`"caseId" = ${owner.caseId}` : Prisma.sql`"consultationId" = ${owner.consultationId}`}
      LIMIT 1`;
    if (!rows[0]) throw new Error("AI folder vanished right after it was created");
    return rows[0].id;
  }

  /** Files a document into a folder only if it still has none: a user's move while the AI was
   * running wins. Returns whether it was filed. */
  static async fileIfUnfiled(documentId: string, folderId: string): Promise<boolean> {
    const result = await prisma.document.updateMany({ where: { id: documentId, folderId: null }, data: { folderId } });
    return result.count > 0;
  }
}

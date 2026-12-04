import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import prisma from "../src/lib/prisma";
import FolderRepo from "../src/repositories/folder.repository";
import FolderSvc from "../src/services/folder.service";
import DocumentSvc from "../src/services/document.service";
import DocumentRepo from "../src/repositories/document.repository";
import DocumentExtractionQueue from "../src/queues/document-extraction.queue";
import CaseAccess from "../src/utils/case-access";
import ChatSvc from "../src/services/chat.service";
import LawyerUploadSvc from "../src/services/lawyer-upload.service";
import HttpError from "../src/utils/http-error";
import { FOLDER_MAX_DEPTH } from "../src/constants";
import { createFolderSchema, createFolderTreeSchema, listFoldersSchema } from "../src/validation/folder.validation";

// Folder upload plan, phase 1: nested folders. Repos and access checks are stubbed, so these
// specs touch no database.

const scope = { organizationId: "org1", ownerId: null };

type FolderRow = {
  id: string;
  name: string;
  origin: "AI" | "USER" | "UPLOAD";
  parentId: string | null;
  caseId: string | null;
  consultationId: string | null;
  status: "ACTIVE" | "ARCHIVED";
};

const stash = {
  findById: FolderRepo.findById,
  path: FolderRepo.path,
  subtreeIds: FolderRepo.subtreeIds,
  height: FolderRepo.height,
  create: FolderRepo.create,
  createMany: FolderRepo.createMany,
  update: FolderRepo.update,
  findOrCreateAiFolder: FolderRepo.findOrCreateAiFolder,
  fileIfUnfiled: FolderRepo.fileIfUnfiled,
  loadAccessibleCase: CaseAccess.loadAccessibleCase,
  assertCanContribute: CaseAccess.assertCanContribute,
  assertCanEdit: CaseAccess.assertCanEdit,
  transaction: prisma.$transaction,
  docFindById: DocumentRepo.findById,
  docUpdate: DocumentRepo.update,
  consultationWritable: ChatSvc.assertConsultationWritable,
  consultationAccess: ChatSvc.assertConsultationAccess,
  folderFindMany: prisma.folder.findMany,
  enqueue: DocumentExtractionQueue.enqueue,
};

function restore() {
  Object.assign(FolderRepo, {
    findById: stash.findById,
    path: stash.path,
    subtreeIds: stash.subtreeIds,
    height: stash.height,
    create: stash.create,
    createMany: stash.createMany,
    update: stash.update,
    findOrCreateAiFolder: stash.findOrCreateAiFolder,
    fileIfUnfiled: stash.fileIfUnfiled,
  });
  Object.assign(CaseAccess, {
    loadAccessibleCase: stash.loadAccessibleCase,
    assertCanContribute: stash.assertCanContribute,
    assertCanEdit: stash.assertCanEdit,
  });
  Object.assign(DocumentRepo, { findById: stash.docFindById, update: stash.docUpdate });
  Object.assign(DocumentExtractionQueue, { enqueue: stash.enqueue });
  (prisma as any).$transaction = stash.transaction;
  Object.assign(ChatSvc, { assertConsultationWritable: stash.consultationWritable, assertConsultationAccess: stash.consultationAccess });
  (prisma.folder as any).findMany = stash.folderFindMany;
}

async function errorOf(run: () => Promise<unknown>): Promise<HttpError> {
  try {
    await run();
  } catch (error) {
    return error as HttpError;
  }
  throw new Error("expected an error");
}

/** An in-memory folder table: FolderRepo's reads walk it like the recursive CTEs do. */
function useFolders(rows: FolderRow[]) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  (FolderRepo as any).findById = async (id: string) => byId.get(id) ?? null;
  (FolderRepo as any).path = async (id: string) => {
    const out: FolderRow[] = [];
    for (let f = byId.get(id); f; f = f.parentId ? byId.get(f.parentId) : undefined) out.unshift(f);
    return out.map(({ id: fid, name, parentId }) => ({ id: fid, name, parentId }));
  };
  (FolderRepo as any).subtreeIds = async (id: string) => {
    const out = [id];
    for (let i = 0; i < out.length; i += 1) for (const r of rows) if (r.parentId === out[i]) out.push(r.id);
    return out;
  };
  (FolderRepo as any).height = async (id: string) => {
    const heightOf = (fid: string): number => 1 + Math.max(0, ...rows.filter((r) => r.parentId === fid).map((r) => heightOf(r.id)));
    return heightOf(id);
  };
  return byId;
}

const folder = (id: string, parentId: string | null, extra: Partial<FolderRow> = {}): FolderRow => ({
  id,
  name: id,
  origin: "USER",
  parentId,
  caseId: "c1",
  consultationId: null,
  status: "ACTIVE",
  ...extra,
});

describe("folder validation", () => {
  it("needs exactly one of caseId and consultationId", () => {
    expect(listFoldersSchema.validate({}).error).to.exist;
    expect(listFoldersSchema.validate({ caseId: "c1", consultationId: "k1" }).error).to.exist;
    expect(listFoldersSchema.validate({ caseId: "c1" }).value).to.include({ parentId: "root", status: "ACTIVE" });
  });

  it("refuses a name with a slash, or . and ..", () => {
    expect(createFolderSchema.validate({ caseId: "c1", name: "a/b" }).error).to.exist;
    expect(createFolderSchema.validate({ caseId: "c1", name: ".." }).error).to.exist;
    expect(createFolderSchema.validate({ caseId: "c1", name: "  Evidence  " }).value.name).to.equal("Evidence");
  });

  it("takes any number of tree paths", () => {
    const paths = Array.from({ length: 5000 }, (_, i) => `Evidence/${i}`);
    expect(createFolderTreeSchema.validate({ caseId: "c1", paths }).error).to.equal(undefined);
  });
});

describe("FolderSvc", () => {
  let contributed: string[];

  beforeEach(() => {
    contributed = [];
    (CaseAccess as any).loadAccessibleCase = async (caseId: string) => ({ id: caseId, organizationId: "org1" });
    (CaseAccess as any).assertCanContribute = async (caseId: string) => {
      contributed.push(caseId);
      return { id: caseId, organizationId: "org1" };
    };
    (CaseAccess as any).assertCanEdit = async (caseId: string) => ({ id: caseId, organizationId: "org1" });
  });
  afterEach(restore);

  describe("authorize", () => {
    it("hides a case from another organization's workspace", async () => {
      (CaseAccess as any).loadAccessibleCase = async () => ({ id: "c1", organizationId: "other-org" });
      const error = await errorOf(() => FolderSvc.authorize(scope, "u1", { caseId: "c1", consultationId: null }, "read"));
      expect(error.statusCode).to.equal(404);
    });

    it("needs upload access to create in a case", async () => {
      useFolders([]);
      (FolderRepo as any).create = async (data: object) => data;
      await FolderSvc.create(scope, "u1", { caseId: "c1", name: "Evidence" });
      expect(contributed).to.deep.equal(["c1"]);
    });
  });

  describe("create", () => {
    it("creates a USER folder, even next to a same-name sibling", async () => {
      useFolders([folder("Evidence", null)]);
      let created: any;
      (FolderRepo as any).create = async (data: object) => (created = data);
      await FolderSvc.create(scope, "u1", { caseId: "c1", name: "Evidence" });
      expect(created).to.deep.include({ name: "Evidence", origin: "USER", parentId: null, caseId: "c1", consultationId: null, createdById: "u1" });
    });

    it("refuses a parent from another case", async () => {
      useFolders([folder("p", null, { caseId: "c2" })]);
      const error = await errorOf(() => FolderSvc.create(scope, "u1", { caseId: "c1", name: "x", parentId: "p" }));
      expect(error.statusCode).to.equal(404);
    });

    it(`stops at ${FOLDER_MAX_DEPTH} levels deep`, async () => {
      const chain = Array.from({ length: FOLDER_MAX_DEPTH }, (_, i) => folder(`f${i}`, i ? `f${i - 1}` : null));
      useFolders(chain);
      (FolderRepo as any).create = async (data: object) => data;
      const error = await errorOf(() => FolderSvc.create(scope, "u1", { caseId: "c1", name: "x", parentId: `f${FOLDER_MAX_DEPTH - 1}` }));
      expect(error.code).to.equal("FOLDER_TOO_DEEP");
      await FolderSvc.create(scope, "u1", { caseId: "c1", name: "x", parentId: `f${FOLDER_MAX_DEPTH - 2}` });
    });
  });

  describe("createTree", () => {
    let inserted: any[][];

    beforeEach(() => {
      inserted = [];
      (FolderRepo as any).createMany = async (rows: any[]) => {
        inserted.push(rows);
      };
      (prisma as any).$transaction = async (fn: (tx: unknown) => Promise<unknown>) => fn({});
    });

    it("creates every folder of the tree, parents first, keeping the uploaded names", async () => {
      useFolders([]);
      const { folders } = await FolderSvc.createTree(scope, "u1", {
        caseId: "c1",
        paths: ["Evidence/2024/Invoices", "Evidence\\2023", "/Notes/"],
      });
      expect(Object.keys(folders).sort()).to.deep.equal(["Evidence", "Evidence/2023", "Evidence/2024", "Evidence/2024/Invoices", "Notes"]);
      expect(inserted.map((level) => level.map((r) => r.name).sort())).to.deep.equal([
        ["Evidence", "Notes"],
        ["2023", "2024"],
        ["Invoices"],
      ]);
      const invoices = inserted[2]![0];
      expect(invoices).to.include({ origin: "UPLOAD", parentId: folders["Evidence/2024"], caseId: "c1", createdById: "u1" });
      expect(inserted[0]!.every((r) => r.parentId === null)).to.equal(true);
    });

    it("never merges into an existing folder of the same name", async () => {
      useFolders([folder("existing", null, { name: "Evidence" })]);
      const { folders } = await FolderSvc.createTree(scope, "u1", { caseId: "c1", paths: ["Evidence"] });
      expect(folders.Evidence).to.not.equal("existing");
      expect(inserted[0]![0]).to.include({ name: "Evidence", origin: "UPLOAD" });
    });

    it("hangs the tree under the given parent", async () => {
      useFolders([folder("p", null)]);
      const { folders } = await FolderSvc.createTree(scope, "u1", { caseId: "c1", parentId: "p", paths: ["A"] });
      expect(inserted[0]![0]).to.include({ id: folders.A, parentId: "p" });
    });

    it("refuses a path that is too deep, or has a bad segment, before writing", async () => {
      useFolders([]);
      const deep = Array.from({ length: FOLDER_MAX_DEPTH + 1 }, (_, i) => `d${i}`).join("/");
      expect((await errorOf(() => FolderSvc.createTree(scope, "u1", { caseId: "c1", paths: [deep] }))).code).to.equal("FOLDER_TOO_DEEP");
      expect((await errorOf(() => FolderSvc.createTree(scope, "u1", { caseId: "c1", paths: ["A/../B"] }))).code).to.equal("INVALID_FOLDER_PATH");
      expect(inserted).to.deep.equal([]);
    });
  });

  describe("update", () => {
    let updated: any;

    beforeEach(() => {
      updated = undefined;
      (FolderRepo as any).update = async (_id: string, data: object) => (updated = data);
    });

    it("refuses moving a folder into its own subfolder", async () => {
      useFolders([folder("a", null), folder("b", "a"), folder("c", "b")]);
      const error = await errorOf(() => FolderSvc.update(scope, "u1", "a", { parentId: "c" }));
      expect(error.code).to.equal("FOLDER_MOVE_CYCLE");
    });

    it("refuses a move that would nest too deep", async () => {
      const chain = Array.from({ length: FOLDER_MAX_DEPTH - 1 }, (_, i) => folder(`f${i}`, i ? `f${i - 1}` : null));
      useFolders([...chain, folder("x", null), folder("y", "x")]);
      const error = await errorOf(() => FolderSvc.update(scope, "u1", "x", { parentId: `f${FOLDER_MAX_DEPTH - 2}` }));
      expect(error.code).to.equal("FOLDER_TOO_DEEP");
    });

    it("hands an AI folder to the user once they rename or move it", async () => {
      useFolders([folder("ai", null, { origin: "AI", name: "Contracts" })]);
      await FolderSvc.update(scope, "u1", "ai", { name: "Agreements" });
      expect(updated).to.deep.equal({ name: "Agreements", origin: "USER" });
    });

    it("writes nothing when nothing changes", async () => {
      useFolders([folder("a", null)]);
      await FolderSvc.update(scope, "u1", "a", { name: "a", parentId: null });
      expect(updated).to.equal(undefined);
    });
  });

  describe("remove", () => {
    it("refuses to delete a folder that isn't archived, like a file", async () => {
      useFolders([folder("a", null)]);
      const error = await errorOf(() => FolderSvc.remove(scope, "u1", "a"));
      expect(error.statusCode).to.equal(409);
      expect(error.code).to.equal("FOLDER_NOT_ARCHIVED");
    });
  });

  describe("fileByCategory", () => {
    let filed: Array<[string, string]>;

    beforeEach(() => {
      filed = [];
      (FolderRepo as any).findOrCreateAiFolder = async () => "ai-folder";
      (FolderRepo as any).fileIfUnfiled = async (documentId: string, folderId: string) => {
        filed.push([documentId, folderId]);
        return true;
      };
    });

    const doc = { id: "d1", userId: "u1", caseId: "c1", consultationId: null, folderId: null };

    it("files a root document into the AI folder of its category", async () => {
      useFolders([folder("ai-folder", null, { origin: "AI" })]);
      expect(await FolderSvc.fileByCategory(doc, " Contracts ")).to.equal("ai-folder");
      expect(filed).to.deep.equal([["d1", "ai-folder"]]);
    });

    it("leaves a document that already has a folder, or no category, alone", async () => {
      useFolders([folder("ai-folder", null, { origin: "AI" })]);
      expect(await FolderSvc.fileByCategory({ ...doc, folderId: "upload" }, "Contracts")).to.equal(null);
      expect(await FolderSvc.fileByCategory(doc, "  ")).to.equal(null);
      expect(filed).to.deep.equal([]);
    });

    it("leaves the document at the root when the AI folder is archived", async () => {
      useFolders([folder("ai-folder", null, { origin: "AI", status: "ARCHIVED" })]);
      expect(await FolderSvc.fileByCategory(doc, "Contracts")).to.equal(null);
      expect(filed).to.deep.equal([]);
    });

    it("reports null when the user moved the document meanwhile", async () => {
      useFolders([folder("ai-folder", null, { origin: "AI" })]);
      (FolderRepo as any).fileIfUnfiled = async () => false;
      expect(await FolderSvc.fileByCategory(doc, "Contracts")).to.equal(null);
    });
  });
});

describe("DocumentSvc.update with folderId", () => {
  let written: any;

  beforeEach(() => {
    written = undefined;
    (DocumentRepo as any).findById = async () => ({ id: "d1", caseId: "c1", consultationId: null, folderId: null });
    (DocumentRepo as any).update = async (_id: string, _scope: unknown, data: object) => {
      written = data;
      return true;
    };
    (DocumentExtractionQueue as any).enqueue = () => {};
    (CaseAccess as any).assertCanEdit = async (caseId: string) => ({ id: caseId, organizationId: "org1" });
  });
  afterEach(restore);

  it("moves a document into a folder of its case", async () => {
    useFolders([folder("f1", null)]);
    await DocumentSvc.update("d1", scope, "u1", { folderId: "f1" });
    expect(written).to.deep.equal({ folderId: "f1" });
  });

  it("refuses a folder from another case", async () => {
    useFolders([folder("f2", null, { caseId: "c2" })]);
    const error = await errorOf(() => DocumentSvc.update("d1", scope, "u1", { folderId: "f2" }));
    expect(error.statusCode).to.equal(404);
    expect(written).to.equal(undefined);
  });

  it("drops the old folder when the document moves to another case", async () => {
    useFolders([]);
    (DocumentRepo as any).findById = async () => ({ id: "d1", caseId: "c1", consultationId: null, folderId: "f1" });
    await DocumentSvc.update("d1", scope, "u1", { caseId: "c2" });
    expect(written).to.deep.equal({ caseId: "c2", folderId: null });
  });
});

describe("consultation folders (phase 4)", () => {
  afterEach(restore);

  it("creates an attached folder's tree in a standalone consultation, checked as a chat write", async () => {
    const checked: string[] = [];
    (ChatSvc as any).assertConsultationWritable = async (_s: unknown, _u: string, id: string) => {
      checked.push(id);
    };
    (CaseAccess as any).assertCanContribute = async () => {
      throw new Error("case access must not be asked for a consultation folder");
    };
    const inserted: any[] = [];
    (FolderRepo as any).createMany = async (rows: any[]) => inserted.push(...rows);
    (prisma as any).$transaction = async (fn: (tx: unknown) => Promise<unknown>) => fn({});
    useFolders([]);
    const { folders } = await FolderSvc.createTree(scope, "u1", { consultationId: "k1", paths: ["Evidence/2024"] });
    expect(checked).to.deep.equal(["k1"]);
    expect(inserted.map((r) => [r.name, r.caseId, r.consultationId])).to.deep.equal([["Evidence", null, "k1"], ["2024", null, "k1"]]);
    expect(Object.keys(folders)).to.deep.equal(["Evidence", "Evidence/2024"]);
  });

  it("lets a consultation upload name only that consultation's folders", async () => {
    (prisma.folder as any).findMany = async () => [{ id: "f1", caseId: null, consultationId: "k1" }];
    await LawyerUploadSvc.assertFoldersFit(["f1"], undefined, "k1");
    const error = await errorOf(() => LawyerUploadSvc.assertFoldersFit(["f1"], undefined, "k2"));
    expect(error.statusCode).to.equal(404);
  });
});

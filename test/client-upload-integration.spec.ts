import { expect } from "chai";
import { after, before, describe, it } from "mocha";
import { randomUUID } from "crypto";
import prisma from "../src/lib/prisma";
import ClientUploadSvc from "../src/services/client-upload.service";
import UploadSvc from "../src/services/upload.service";
import HttpError from "../src/utils/http-error";
import type { ClientWorkspace } from "../src/services/client-case.service";
import ClientFolders, { topLevelFolderFor } from "../src/services/client-document-folder.service";
import ClientEvidenceSvc from "../src/services/client-evidence.service";

// The client app's uploads and nested folders (client upload parity plan, phase 1), against the
// dev database, on this spec's own client accounts and cases only, all removed afterwards.

async function errorOf(run: () => Promise<unknown>): Promise<HttpError> {
  try {
    await run();
  } catch (error) {
    return error as HttpError;
  }
  throw new Error("expected an error");
}

describe("ClientUploadSvc against the database", () => {
  const userIds: string[] = [];
  const orgIds: string[] = [];
  let me: { userId: string; workspace: ClientWorkspace; caseId: string; otherCaseId: string };
  let stranger: { userId: string; workspace: ClientWorkspace; caseId: string };

  async function client(tenantCode: "UK" | "KR") {
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { code: tenantCode } });
    const suffix = `client-up-${randomUUID().slice(0, 8)}`;
    const user = await prisma.user.create({ data: { username: suffix, email: `${suffix}@fixture.invalid`, role: "USER", tenantId: tenant.id } });
    const org = await prisma.organization.create({ data: { name: "Fixture", slug: suffix, isPersonal: true, createdById: user.id, tenantId: tenant.id } });
    userIds.push(user.id);
    orgIds.push(org.id);
    const newCase = () => prisma.case.create({ data: { userId: user.id, organizationId: org.id, caseName: "Client fixture" } });
    return { userId: user.id, workspace: { id: org.id, role: "OWNER", tenantCode } as ClientWorkspace, newCase };
  }

  before(async () => {
    const a = await client("UK");
    me = { ...a, caseId: (await a.newCase()).id, otherCaseId: (await a.newCase()).id };
    const b = await client("UK");
    stranger = { ...b, caseId: (await b.newCase()).id };
  });

  after(async () => {
    await prisma.documentUploadGrant.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.document.deleteMany({ where: { organizationId: { in: orgIds } } });
    await prisma.case.deleteMany({ where: { organizationId: { in: orgIds } } });
    await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it("creates nested folders on the client's own case and lists them with counts", async () => {
    const { folders } = await ClientUploadSvc.createFolderTree(me.workspace, me.userId, me.caseId, ["Evidence/2024", "Evidence/2023"], null);
    expect(Object.keys(folders).sort()).to.deep.equal(["Evidence", "Evidence/2023", "Evidence/2024"]);
    const top = await ClientUploadSvc.listFolders(me.workspace, me.userId, me.caseId, "root", "ACTIVE");
    expect(top.map((f) => f.name)).to.include("Evidence");
    const inner = await ClientUploadSvc.listFolders(me.workspace, me.userId, me.caseId, folders.Evidence!, "ACTIVE");
    expect(inner.map((f) => f.name).sort()).to.deep.equal(["2023", "2024"]);
    const path = await ClientUploadSvc.folderPath(me.workspace, me.userId, me.caseId, folders["Evidence/2024"]!);
    expect(path.map((f) => f.name)).to.deep.equal(["Evidence", "2024"]);
  });

  it("refuses another client's case, and a folder from another of the client's cases", async () => {
    expect((await errorOf(() => ClientUploadSvc.createFolder(me.workspace, me.userId, stranger.caseId, "x", null))).statusCode).to.equal(404);
    const other = await ClientUploadSvc.createFolder(me.workspace, me.userId, me.otherCaseId, "Elsewhere", null);
    expect((await errorOf(() => ClientUploadSvc.archiveFolder(me.workspace, me.userId, me.caseId, other.id))).statusCode).to.equal(404);
    expect((await errorOf(() => ClientUploadSvc.createFolder(stranger.workspace, stranger.userId, me.caseId, "x", null))).statusCode).to.equal(404);
  });

  it("moves only this case's documents, and a folder deletes only once archived", async () => {
    const folder = await ClientUploadSvc.createFolder(me.workspace, me.userId, me.caseId, "Bills", null);
    const here = await prisma.document.create({ data: { userId: me.userId, organizationId: me.workspace.id, caseId: me.caseId, name: "a.pdf", fileSize: 3 * 1024 ** 3 } });
    const there = await prisma.document.create({ data: { userId: me.userId, organizationId: me.workspace.id, caseId: me.otherCaseId, name: "b.pdf" } });
    const moved = await ClientUploadSvc.moveDocuments(me.workspace, me.userId, me.caseId, [here.id, there.id], folder.id);
    expect(moved.succeeded).to.deep.equal([here.id]);
    expect(moved.failed.map((f) => f.id)).to.deep.equal([there.id]);
    expect((await prisma.document.findUniqueOrThrow({ where: { id: here.id } })).folderId).to.equal(folder.id);

    const [bills] = (await ClientUploadSvc.listFolders(me.workspace, me.userId, me.caseId, "root", "ACTIVE")).filter((f) => f.id === folder.id);
    expect(bills).to.include({ documentCount: 1, totalBytes: 3 * 1024 ** 3 });

    expect((await errorOf(() => ClientUploadSvc.deleteFolder(me.workspace, me.userId, me.caseId, folder.id))).code).to.equal("FOLDER_NOT_ARCHIVED");
    await prisma.folder.update({ where: { id: folder.id }, data: { status: "ARCHIVED" } });
    const archived = await ClientUploadSvc.listArchivedFolders(me.workspace, me.userId, me.caseId);
    expect(archived.map((f) => f.id)).to.include(folder.id);
  });

  it("presigns uploads into a folder of the case, with no size limit", async () => {
    const folder = await ClientUploadSvc.createFolder(me.workspace, me.userId, me.caseId, "Big", null);
    const items = await ClientUploadSvc.presign(me.workspace, me.userId, me.caseId, [
      { filename: "small.pdf", contentType: "application/pdf", fileSize: 1024, folderId: folder.id },
    ]);
    expect(items).to.have.length(1);
    const grant = await prisma.documentUploadGrant.findUniqueOrThrow({ where: { key: items[0]!.key } });
    expect(grant).to.include({ caseId: me.caseId, folderId: folder.id, userId: me.userId });
    // A folder from another case is refused before anything is signed.
    const other = await ClientUploadSvc.createFolder(me.workspace, me.userId, me.otherCaseId, "Other", null);
    const error = await errorOf(() =>
      ClientUploadSvc.presign(me.workspace, me.userId, me.caseId, [{ filename: "x.pdf", contentType: "application/pdf", fileSize: 1, folderId: other.id }]),
    );
    expect(error.statusCode).to.equal(404);
  });

  it("confirms through the shared pipeline and returns client document DTOs with folderId", async () => {
    const folder = await ClientUploadSvc.createFolder(me.workspace, me.userId, me.caseId, "Confirmed", null);
    const original = UploadSvc.confirm;
    UploadSvc.confirm = async () =>
      [await prisma.document.create({ data: { userId: me.userId, organizationId: me.workspace.id, caseId: me.caseId, name: "c.pdf", folderId: folder.id } })] as never;
    try {
      const [dto] = await ClientUploadSvc.confirm(me.workspace, me.userId, me.caseId, [{ key: "k", name: "c.pdf", folderId: folder.id }]);
      expect(dto).to.include({ name: "c.pdf", folderId: folder.id, status: "PENDING" });
    } finally {
      UploadSvc.confirm = original;
    }
  });

  it("masks resident numbers in KR folder names, keeping the client's own paths as keys", async () => {
    const kr = await client("KR");
    const caseId = (await kr.newCase()).id;
    const path = "증거/900101-1234567";
    const { folders } = await ClientUploadSvc.createFolderTree(kr.workspace, kr.userId, caseId, [path], null);
    expect(folders[path]).to.be.a("string");
    const saved = await prisma.folder.findUniqueOrThrow({ where: { id: folders[path]! } });
    expect(saved.name).to.not.contain("1234567");
  });

  describe("the old flat-folder endpoints, for the mobile app (phase 2)", () => {
    it("lists and creates top-level Folder names, refusing a same-name folder", async () => {
      const a = await client("UK");
      const caseId = (await a.newCase()).id;
      await ClientFolders.create(a.workspace, a.userId, caseId, "Receipts");
      const error = await errorOf(() => ClientFolders.create(a.workspace, a.userId, caseId, "receipts"));
      expect(error.code).to.equal("FOLDER_EXISTS");
      // A nested folder isn't a flat name; an archived one isn't shown.
      const { folders } = await ClientUploadSvc.createFolderTree(a.workspace, a.userId, caseId, ["Evidence/Inner"], null);
      await prisma.folder.create({ data: { caseId, name: "Old", origin: "USER", status: "ARCHIVED", createdById: a.userId } });
      expect(await ClientFolders.list(a.workspace, caseId)).to.deep.equal({ folders: ["Evidence", "Receipts"] });
      const made = await prisma.folder.findFirstOrThrow({ where: { caseId, name: "Receipts" } });
      expect(made).to.include({ origin: "USER", parentId: null });
      expect(folders["Evidence/Inner"]).to.be.a("string");
    });

    it("moves by name into the top-level folder (made if missing) and back to the top level", async () => {
      const a = await client("UK");
      const caseId = (await a.newCase()).id;
      const doc = await prisma.document.create({ data: { userId: a.userId, organizationId: a.workspace.id, caseId, name: "r.pdf" } });
      await ClientEvidenceSvc.categorizeDocuments(a.workspace, a.userId, caseId, [doc.id], "Bills");
      const bills = await prisma.folder.findFirstOrThrow({ where: { caseId, parentId: null, name: "Bills" } });
      expect(bills.origin).to.equal("USER");
      expect(await prisma.document.findUniqueOrThrow({ where: { id: doc.id } })).to.include({ folderId: bills.id, category: "Bills", clientCategorySet: true });
      // Moving a second time into "bills" reuses the same folder.
      await ClientEvidenceSvc.categorizeDocuments(a.workspace, a.userId, caseId, [doc.id], "bills");
      expect(await prisma.folder.count({ where: { caseId, parentId: null } })).to.equal(1);
      await ClientEvidenceSvc.categorizeDocuments(a.workspace, a.userId, caseId, [doc.id], null);
      expect(await prisma.document.findUniqueOrThrow({ where: { id: doc.id } })).to.include({ folderId: null, category: null });
      // The folder stays, as a remembered folder did.
      expect((await ClientFolders.list(a.workspace, caseId)).folders).to.deep.equal(["Bills"]);
    });

    it("prefers the client's own folder over the AI's of the same name", async () => {
      const a = await client("UK");
      const caseId = (await a.newCase()).id;
      await prisma.folder.create({ data: { caseId, name: "Contracts", origin: "AI", createdById: a.userId } });
      const mine = await prisma.folder.create({ data: { caseId, name: "contracts", origin: "USER", createdById: a.userId } });
      const picked = await prisma.$transaction((tx) => topLevelFolderFor(tx, caseId, "CONTRACTS", a.userId));
      expect(picked).to.equal(mine.id);
    });
  });
});

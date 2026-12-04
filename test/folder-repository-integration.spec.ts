import { expect } from "chai";
import { after, before, describe, it } from "mocha";
import { randomUUID } from "crypto";
import prisma from "../src/lib/prisma";
import FolderRepo from "../src/repositories/folder.repository";

// FolderRepo's raw SQL (recursive CTEs, the AI folder upsert) against the real dev database, on
// this spec's own lawyer, case and documents only, all removed afterwards.

describe("FolderRepo against the database", () => {
  const suffix = `folders-${randomUUID().slice(0, 8)}`;
  let userId: string;
  let caseId: string;
  const owner = () => ({ caseId, consultationId: null });

  before(async () => {
    const user = await prisma.user.create({ data: { username: suffix, email: `${suffix}@fixture.invalid`, role: "LAWYER" } });
    userId = user.id;
    caseId = (await prisma.case.create({ data: { userId, caseName: "Folder fixture" } })).id;
  });

  after(async () => {
    await prisma.document.deleteMany({ where: { caseId } });
    await prisma.case.deleteMany({ where: { id: caseId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  it("keeps one AI folder per category, matching names case-insensitively", async () => {
    const [a, b] = await Promise.all([
      FolderRepo.findOrCreateAiFolder(owner(), "Contracts", userId),
      FolderRepo.findOrCreateAiFolder(owner(), "contracts", userId),
    ]);
    expect(a).to.equal(b);
    expect(await prisma.folder.count({ where: { caseId, origin: "AI" } })).to.equal(1);
  });

  it("lets USER and UPLOAD folders share an AI folder's name", async () => {
    await FolderRepo.create({ ...owner(), name: "Contracts", origin: "UPLOAD", parentId: null, createdById: userId });
    await FolderRepo.create({ ...owner(), name: "Contracts", origin: "USER", parentId: null, createdById: userId });
    expect(await prisma.folder.count({ where: { caseId, name: { equals: "Contracts", mode: "insensitive" } } })).to.equal(3);
  });

  it("refuses a folder with both a case and a consultation, or neither", async () => {
    let refused = 0;
    for (const data of [{ caseId, consultationId: randomUUID() }, { caseId: null, consultationId: null }]) {
      await prisma.folder.create({ data: { ...data, name: "x", createdById: userId } }).catch(() => (refused += 1));
    }
    expect(refused).to.equal(2);
  });

  it("walks the tree: path, subtree, height, and per-folder totals", async () => {
    const top = await FolderRepo.create({ ...owner(), name: "Evidence", origin: "UPLOAD", parentId: null, createdById: userId });
    const mid = await FolderRepo.create({ ...owner(), name: "2024", origin: "UPLOAD", parentId: top.id, createdById: userId });
    const leaf = await FolderRepo.create({ ...owner(), name: "Invoices", origin: "UPLOAD", parentId: mid.id, createdById: userId });
    await prisma.document.createMany({
      data: [
        { userId, caseId, name: "a.pdf", fileSize: 1000, folderId: mid.id },
        { userId, caseId, name: "b.pdf", fileSize: 2_000_000_000, folderId: leaf.id },
        { userId, caseId, name: "c.pdf", fileSize: 2_000_000_000, folderId: leaf.id },
        { userId, caseId, name: "old.pdf", fileSize: 5, folderId: leaf.id, status: "ARCHIVED" },
      ],
    });

    expect((await FolderRepo.path(leaf.id)).map((f) => f.name)).to.deep.equal(["Evidence", "2024", "Invoices"]);
    expect((await FolderRepo.subtreeIds(top.id)).sort()).to.deep.equal([top.id, mid.id, leaf.id].sort());
    expect(await FolderRepo.height(top.id)).to.equal(3);
    expect(await FolderRepo.height(leaf.id)).to.equal(1);

    const evidence = (await FolderRepo.listChildren(owner(), null, "ACTIVE")).find((f) => f.id === top.id)!;
    // Over 2^31 bytes in total: summed as bigint, returned as a Number.
    expect(evidence).to.include({ documentCount: 3, totalBytes: 4_000_001_000 });
    const [year] = await FolderRepo.listChildren(owner(), top.id, "ACTIVE");
    expect(year).to.include({ id: mid.id, documentCount: 3 });
  });

  it("files a document only while it has no folder", async () => {
    const aiId = await FolderRepo.findOrCreateAiFolder(owner(), "Contracts", userId);
    const doc = await prisma.document.create({ data: { userId, caseId, name: "d.pdf" } });
    expect(await FolderRepo.fileIfUnfiled(doc.id, aiId)).to.equal(true);
    const other = await FolderRepo.create({ ...owner(), name: "Mine", origin: "USER", parentId: null, createdById: userId });
    expect(await FolderRepo.fileIfUnfiled(doc.id, other.id)).to.equal(false);
    expect((await prisma.document.findUnique({ where: { id: doc.id } }))!.folderId).to.equal(aiId);
  });

  it("lists archived folders whose parent isn't archived, with their subtree", async () => {
    const top = await FolderRepo.create({ ...owner(), name: "Old", origin: "USER", parentId: null, createdById: userId });
    const sub = await FolderRepo.create({ ...owner(), name: "Older", origin: "USER", parentId: top.id, createdById: userId });
    const live = await FolderRepo.create({ ...owner(), name: "Live", origin: "USER", parentId: null, createdById: userId });
    const lone = await FolderRepo.create({ ...owner(), name: "Lone", origin: "USER", parentId: live.id, createdById: userId });
    await FolderRepo.setStatus([top.id, sub.id, lone.id], "ARCHIVED");
    await prisma.document.createMany({
      data: [
        { userId, caseId, name: "x.pdf", fileSize: 10, folderId: sub.id, status: "ARCHIVED" },
        { userId, caseId, name: "y.pdf", fileSize: 5, folderId: lone.id, status: "ARCHIVED" },
      ],
    });

    const roots = await FolderRepo.listArchivedRoots(owner());
    const byName = new Map(roots.map((r) => [r.name, r]));
    // "Older" goes with "Old"; "Lone" is listed because its parent "Live" is active.
    expect([...byName.keys()].filter((n) => ["Old", "Older", "Lone", "Live"].includes(n)).sort()).to.deep.equal(["Lone", "Old"]);
    expect(byName.get("Old")).to.include({ documentCount: 1, totalBytes: 10 });
    expect([...byName.get("Old")!.folderIds].sort()).to.deep.equal([top.id, sub.id].sort());
    expect(byName.get("Lone")).to.include({ documentCount: 1, totalBytes: 5 });
  });

  it("deletes subfolders with their folder and leaves documents at the root", async () => {
    const top = await FolderRepo.create({ ...owner(), name: "Gone", origin: "USER", parentId: null, createdById: userId });
    const child = await FolderRepo.create({ ...owner(), name: "Child", origin: "USER", parentId: top.id, createdById: userId });
    const doc = await prisma.document.create({ data: { userId, caseId, name: "e.pdf", folderId: child.id } });
    await FolderRepo.delete(top.id);
    expect(await prisma.folder.count({ where: { id: { in: [top.id, child.id] } } })).to.equal(0);
    expect((await prisma.document.findUnique({ where: { id: doc.id } }))!.folderId).to.equal(null);
  });
});

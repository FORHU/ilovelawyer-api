import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import DocumentSvc from "../src/services/document.service";
import UploadSvc from "../src/services/upload.service";
import LawyerUploadCtrl from "../src/controllers/lawyer-upload.controller";
import FilesRepo from "../src/repositories/files.repository";
import DocumentRepo from "../src/repositories/document.repository";
import DocumentExtractionQueue from "../src/queues/document-extraction.queue";
import CaseAccess from "../src/utils/case-access";
import prisma from "../src/lib/prisma";
import * as s3 from "../src/utils/s3";
import { firmScope } from "../src/utils/workspace";

// #888: POST /api/lawyer/uploads/confirm checks each file on its own, so one file that isn't what
// its extension says (a text file renamed to .pdf) no longer keeps the valid files in the same
// batch out. Everything below the service is stubbed: no database or S3.

describe("#888 - per-file upload confirm", () => {
  const restore: (() => void)[] = [];
  const stub = (obj: object, key: string, value: unknown) => {
    const target = obj as Record<string, unknown>;
    const original = target[key];
    target[key] = value;
    restore.push(() => {
      target[key] = original;
    });
  };

  const scope = firmScope("org-1");
  const items = [
    { key: "k/real.pdf", name: "real.pdf", contentType: "application/pdf", fileSize: 8 },
    { key: "k/notes.txt", name: "notes.txt", contentType: "text/plain", fileSize: 15 },
    { key: "k/fake.pdf", name: "fake.pdf", contentType: "application/pdf", fileSize: 15 },
  ];
  let objects: Map<string, Buffer>;
  let grants: Map<string, string>;
  let created: { name: string }[];
  let enqueued: string[];
  let transactions: number;

  beforeEach(() => {
    objects = new Map([
      ["k/real.pdf", Buffer.from("%PDF-1.7")],
      ["k/notes.txt", Buffer.from("just some notes")],
      ["k/fake.pdf", Buffer.from("just some notes")],
    ]);
    grants = new Map(items.map((i) => [i.key, i.name]));
    created = [];
    enqueued = [];
    transactions = 0;
    stub(CaseAccess, "assertCanContribute", async () => ({ id: "case-1", organizationId: "org-1" }));
    stub(CaseAccess, "loadAccessibleCase", async () => ({ id: "case-1", organizationId: "org-1" }));
    stub(s3, "s3UrlForKey", (key: string) => `https://s3.example/${key}`);
    stub(s3, "getObjectHead", async (key: string) => {
      const body = objects.get(key);
      if (!body) throw new Error("NoSuchKey");
      return body.subarray(0, 64);
    });
    stub(s3, "deleteFromS3", async () => undefined);
    stub(FilesRepo, "createFile", async (rows: { filename: string; s3Key: string }[]) =>
      rows.map((r, i) => ({ id: `file-${i}`, ...r })),
    );
    stub(DocumentRepo, "createManyAndReturn", async (rows: { name: string }[]) => {
      created.push(...rows);
      return rows.map((r, i) => ({ id: `doc-${i}`, caseId: "case-1", ...r }));
    });
    const match = (where: { key: string; userId: string; caseId: string; filename: string }) =>
      where.userId === "user-1" && where.caseId === "case-1" && grants.get(where.key) === where.filename;
    stub(prisma.documentUploadGrant, "count", async ({ where }: { where: Parameters<typeof match>[0] }) => Number(match(where)));
    stub(prisma, "$transaction", async (fn: (tx: unknown) => unknown) => {
      transactions += 1;
      return fn({
        documentUploadGrant: {
          deleteMany: async ({ where }: { where: Parameters<typeof match>[0] }) => ({ count: Number(match(where) && grants.delete(where.key)) }),
        },
      });
    });
    stub(prisma.folder, "findMany", async () => []);
    stub(DocumentExtractionQueue, "enqueue", () => undefined);
    stub(DocumentExtractionQueue, "enqueueMany", (ids: string[]) => {
      enqueued.push(...ids);
    });
  });

  afterEach(() => {
    while (restore.length) restore.pop()!();
  });

  it("creates the valid files and returns the fake PDF with its own reason", async () => {
    const result = await DocumentSvc.createEach(scope, "user-1", items, "case-1");

    expect(result.documents.map((d) => d.name)).to.deep.equal(["real.pdf", "notes.txt"]);
    expect(result.failed).to.have.length(1);
    expect(result.failed[0]).to.include({ key: "k/fake.pdf", name: "fake.pdf" });
    expect(result.failed[0].error).to.match(/fake\.pdf doesn't look like a real \.pdf file/);
    expect(created.map((d) => d.name)).to.deep.equal(["real.pdf", "notes.txt"]);
    expect(enqueued).to.have.length(2);
  });

  it("leaves the refused file's grant unused so the client can release it", async () => {
    await DocumentSvc.createEach(scope, "user-1", items, "case-1");
    expect([...grants.keys()]).to.deep.equal(["k/fake.pdf"]);
  });

  it("returns every file as failed, and makes nothing, when none pass", async () => {
    const result = await DocumentSvc.createEach(scope, "user-1", [items[2]], "case-1");
    expect(result).to.deep.equal({
      documents: [],
      failed: [{ key: "k/fake.pdf", name: "fake.pdf", error: result.failed[0].error }],
    });
    expect(transactions).to.equal(0);
    expect(grants.has("k/fake.pdf")).to.equal(true);
  });

  it("reports a file whose bytes never reached storage as failed, not the whole batch", async () => {
    objects.delete("k/notes.txt");
    const result = await DocumentSvc.createEach(scope, "user-1", items.slice(0, 2), "case-1");
    expect(result.documents.map((d) => d.name)).to.deep.equal(["real.pdf"]);
    expect(result.failed.map((f) => f.name)).to.deep.equal(["notes.txt"]);
  });

  it("says an empty file is empty, instead of asking to retry the upload", async () => {
    // S3 answers any byte range of a 0-byte object with 416 InvalidRange.
    stub(s3, "getObjectHead", async (key: string) => {
      if (key === "k/empty.txt") throw Object.assign(new Error("InvalidRange"), { $metadata: { httpStatusCode: 416 } });
      return (objects.get(key) ?? Buffer.alloc(0)).subarray(0, 64);
    });
    grants.set("k/empty.txt", "empty.txt");
    const empty = { key: "k/empty.txt", name: "empty.txt", contentType: "text/plain", fileSize: 0 };
    const result = await DocumentSvc.createEach(scope, "user-1", [items[0], empty], "case-1");
    expect(result.documents.map((d) => d.name)).to.deep.equal(["real.pdf"]);
    expect(result.failed).to.deep.equal([{ key: "k/empty.txt", name: "empty.txt", error: result.failed[0].error }]);
    expect(result.failed[0].error).to.match(/^empty\.txt is empty\./);
    // Without a size, the 416 alone says the same.
    const unsized = await DocumentSvc.createEach(scope, "user-1", [{ ...empty, fileSize: undefined }], "case-1");
    expect(unsized.failed[0].error).to.match(/^empty\.txt is empty\./);
  });

  it("refuses the whole batch with the empty file's name where every file must pass", async () => {
    grants.set("k/empty.txt", "empty.txt");
    let err: { statusCode?: number; message?: string; code?: string } | undefined;
    try {
      await DocumentSvc.createMany(scope, "user-1", [items[0], { key: "k/empty.txt", name: "empty.txt", contentType: "text/plain", fileSize: 0 }], "case-1");
    } catch (e) {
      err = e as typeof err;
    }
    expect(err).to.include({ statusCode: 400, code: "EMPTY_FILE" });
    expect(err?.message).to.match(/^empty\.txt is empty\./);
    expect(created).to.deep.equal([]);
  });

  it("still refuses the whole batch when a grant doesn't match", async () => {
    grants.set("k/real.pdf", "someone-else.pdf");
    let err: { statusCode?: number } | undefined;
    try {
      await DocumentSvc.createEach(scope, "user-1", items, "case-1");
    } catch (e) {
      err = e as typeof err;
    }
    expect(err?.statusCode).to.equal(400);
    expect(created).to.deep.equal([]);
  });

  it("keeps createMany all-or-nothing for its other callers", async () => {
    let err: { statusCode?: number; message?: string } | undefined;
    try {
      await DocumentSvc.createMany(scope, "user-1", items, "case-1");
    } catch (e) {
      err = e as typeof err;
    }
    expect(err?.statusCode).to.equal(400);
    expect(err?.message).to.match(/fake\.pdf/);
    expect(created).to.deep.equal([]);
  });

  describe("the endpoint", () => {
    const send = async (body: unknown) => {
      const res = {
        statusCode: 0,
        body: undefined as unknown,
        status(code: number) {
          this.statusCode = code;
          return this;
        },
        json(payload: unknown) {
          this.body = payload;
          return this;
        },
      };
      await LawyerUploadCtrl.confirm({ body, user: { userId: "user-1" }, workspace: scope } as any, res as any);
      return res;
    };

    beforeEach(() => {
      stub(UploadSvc, "confirmEach", async (_scope: unknown, _user: string, confirmItems: typeof items) =>
        DocumentSvc.createEach(scope, "user-1", confirmItems, "case-1"),
      );
    });

    it("answers 201 with { documents, failed } when some files were made", async () => {
      const res = await send({ caseId: "case-1", items });
      expect(res.statusCode).to.equal(201);
      const body = res.body as { documents: { name: string }[]; failed: { name: string }[] };
      expect(body.documents.map((d) => d.name)).to.deep.equal(["real.pdf", "notes.txt"]);
      expect(body.failed.map((f) => f.name)).to.deep.equal(["fake.pdf"]);
    });

    it("answers 200 with no documents when every file was refused", async () => {
      const res = await send({ caseId: "case-1", items: [items[2]] });
      expect(res.statusCode).to.equal(200);
      expect((res.body as { documents: unknown[] }).documents).to.deep.equal([]);
    });
  });
});

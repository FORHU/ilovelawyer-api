/** No upload size limit (decided 2026-12-04 for lawyers, 2026-12-07 for clients): presign, confirm
 * and the create-case-with-documents path all take uploads well over the old 1 GB cap. When presign
 * is told a file's size, that size is still signed into the URL.
 *
 * No live Postgres or S3: CaseAccess, the repos, the queue and the S3 helpers are monkeypatched.
 */
import { firmScope } from "../src/utils/workspace";
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import DocumentSvc from "../src/services/document.service";
import CaseSvc from "../src/services/case.service";
import DocumentRepo from "../src/repositories/document.repository";
import FilesRepo from "../src/repositories/files.repository";
import DocumentExtractionQueue from "../src/queues/document-extraction.queue";
import CaseAccess from "../src/utils/case-access";
import prisma from "../src/lib/prisma";
import * as s3 from "../src/utils/s3";
import { formatBytes } from "../src/utils/format-bytes";
import { presignDocumentSchema, createDocumentSchema } from "../src/validation/document.validation";
import { createCaseWithDocumentSchema } from "../src/validation/case.validation";

const GB = 1024 ** 3;
const MB = 1024 * 1024;

const restore: (() => void)[] = [];
function stub(target: any, key: string, value: unknown) {
  const original = target[key];
  restore.push(() => {
    target[key] = original;
  });
  target[key] = value;
}

async function rejection(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error("expected the upload to be refused");
}

describe("no upload size limit", () => {
  it("formatBytes uses binary units", () => {
    expect(formatBytes(0)).to.equal("0 B");
    expect(formatBytes(1536)).to.equal("1.5 KB");
    expect(formatBytes(350 * MB)).to.equal("350 MB");
    expect(formatBytes(1.4 * GB)).to.equal("1.4 GB");
    expect(formatBytes(1024 * GB)).to.equal("1 TB");
  });

  describe("schemas", () => {
    it("presign takes any size, and still refuses a missing size", () => {
      expect(presignDocumentSchema.validate({ filename: "a.txt", contentType: "text/plain", fileSize: 0 }).error).to.equal(undefined);
      expect(presignDocumentSchema.validate({ filename: "a.mp4", contentType: "video/mp4", fileSize: 40 * GB }).error).to.equal(undefined);
      expect(
        presignDocumentSchema.validate({ files: [{ filename: "a.mp4", contentType: "video/mp4", fileSize: 40 * GB }] }).error,
      ).to.equal(undefined);
      expect(presignDocumentSchema.validate({ filename: "a.pdf", contentType: "application/pdf" }).error).not.to.equal(undefined);
    });

    it("confirm schemas take a file over 1 GB", () => {
      expect(createDocumentSchema.validate({ key: "k", name: "a.pdf", fileSize: 3 * GB }).error).to.equal(undefined);
      const caseDoc = (fileSize: number) => ({
        caseId: "c1",
        documentData: [{ filename: "a.pdf", s3Key: "k", metaData: { fileSize, mimeType: "application/pdf" } }],
      });
      expect(createCaseWithDocumentSchema.validate(caseDoc(3 * GB)).error).to.equal(undefined);
    });
  });

  describe("services", () => {
    let presigned: { key: string; contentType: string; contentLength?: number }[];
    let writes: string[];

    beforeEach(() => {
      presigned = [];
      writes = [];
      stub(CaseAccess, "isPortfolioShare", async () => false);
    stub(CaseAccess, "loadAccessibleCase", async (caseId: string) => ({ id: caseId, organizationId: "org-1" }));
      stub(s3, "getPresignedUploadUrl", async (key: string, contentType: string, contentLength?: number) => {
        presigned.push({ key, contentType, contentLength });
        return `https://s3.example/${key}`;
      });
      stub(s3, "s3UrlForKey", (key: string) => `https://s3.example/${key}`);
      stub(FilesRepo, "createFile", async (files: unknown[]) => {
        writes.push("file:createMany");
        return files.map((_, i) => ({ id: `file-${i}`, s3Key: "k", filename: "f.pdf" }));
      });
      stub(DocumentRepo, "createManyAndReturn", async (rows: unknown[]) => {
        writes.push("doc:createMany");
        return rows.map((row: any, i) => ({ id: `doc-${i}`, ...row }));
      });
      stub(prisma.documentUploadGrant, "create", async () => ({}));
      stub(prisma.documentUploadGrant, "count", async () => 1);
      stub(s3, "getObjectHead", async () => Buffer.from("%PDF-1.0"));
      stub(prisma, "$transaction", async (fn: (tx: unknown) => unknown) => fn({ documentUploadGrant: { deleteMany: async () => ({ count: 1 }) } }));
      stub(DocumentExtractionQueue, "enqueueMany", () => writes.push("queue:enqueueMany"));
    });

    afterEach(() => {
      while (restore.length) restore.pop()!();
    });

    it("presignMany signs each file's size into its URL", async () => {
      const files = [
        { filename: "a.pdf", contentType: "application/pdf", fileSize: 100 * MB },
        { filename: "b.txt", contentType: "text/plain", fileSize: 0 },
      ];
      const items = await DocumentSvc.presignMany(firmScope("org-1"), "user-1", files, "case-1");
      expect(items).to.have.length(2);
      expect(presigned.map((p) => p.contentLength)).to.deep.equal([100 * MB, 0]);
    });

    it("presignMany signs a batch over 1 GB", async () => {
      const files = Array.from({ length: 11 }, (_, i) => ({ filename: `f${i}.pdf`, contentType: "application/pdf", fileSize: 100 * MB }));
      const items = await DocumentSvc.presignMany(firmScope("org-1"), "user-1", files, "case-1");
      expect(items).to.have.length(11);
    });

    it("single presign signs the size and rejects missing sizes", async () => {
      await DocumentSvc.presign(firmScope("org-1"), "user-1", "a.pdf", "application/pdf", "case-1", undefined, 42);
      await rejection(DocumentSvc.presign(firmScope("org-1"), "user-1", "b.pdf", "application/pdf", "case-1"));
      expect(presigned.map((p) => p.contentLength)).to.deep.equal([42]);
    });

    it("createMany records a batch over 1 GB", async () => {
      const items = [
        { key: "k1", name: "a.pdf", fileSize: 600 * MB },
        { key: "k2", name: "b.pdf", fileSize: 3 * GB },
      ];
      await DocumentSvc.createMany(firmScope("org-1"), "user-1", items, "case-1");
      expect(writes).to.include("doc:createMany");
    });

    it("create-case-with-documents records a batch over 1 GB", async () => {
      stub(CaseSvc, "getById", async () => ({ id: "case-1" }));
      const documentData = [
        { filename: "a.pdf", s3Key: "k1", metaData: { fileSize: 700 * MB, mimeType: "application/pdf" } },
        { filename: "b.pdf", s3Key: "k2", metaData: { fileSize: 700 * MB, mimeType: "application/pdf" } },
      ];
      await CaseSvc.handleCreateCaseWithDocument({ caseId: "case-1", scope: firmScope("org-1"), userId: "user-1" }, documentData);
      expect(writes).to.include("doc:createMany");
    });
  });
});

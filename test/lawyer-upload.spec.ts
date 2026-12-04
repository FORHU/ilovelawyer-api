import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import prisma from "../src/lib/prisma";
import * as s3 from "../src/utils/s3";
import DocumentSvc from "../src/services/document.service";
import StorageQuotaSvc from "../src/services/storage-quota.service";
import LawyerUploadSvc, { lawyerUploadExpirySeconds, multipartPartSize } from "../src/services/lawyer-upload.service";
import requireLawyer from "../src/middleware/require-lawyer.middleware";
import HttpError from "../src/utils/http-error";
import { lawyerConfirmSchema, lawyerPresignSchema } from "../src/validation/lawyer-upload.validation";
import { presignDocumentSchema } from "../src/validation/document.validation";

// Folder upload plan, phase 2: the lawyer upload endpoints. Everything below the service is
// stubbed, so these specs touch no database or S3.

const scope = { organizationId: "org1", ownerId: null };
const MB = 1024 ** 2;
const GB = 1024 ** 3;

const stash = {
  assertCanUploadTo: DocumentSvc.assertCanUploadTo,
  createMany: DocumentSvc.createMany,
  lock: StorageQuotaSvc.lock,
  assertCanStore: StorageQuotaSvc.assertCanStore,
  presignUrl: s3.getPresignedUploadUrl,
  createMultipart: s3.createMultipartUpload,
  partUrl: s3.getPresignedPartUrl,
  transaction: prisma.$transaction,
  folderFindMany: prisma.folder.findMany,
  userFindUnique: prisma.user.findUnique,
};

function restore() {
  Object.assign(DocumentSvc, { assertCanUploadTo: stash.assertCanUploadTo, createMany: stash.createMany });
  Object.assign(StorageQuotaSvc, { lock: stash.lock, assertCanStore: stash.assertCanStore });
  Object.assign(s3, { getPresignedUploadUrl: stash.presignUrl, createMultipartUpload: stash.createMultipart, getPresignedPartUrl: stash.partUrl });
  (prisma as any).$transaction = stash.transaction;
  (prisma.folder as any).findMany = stash.folderFindMany;
  (prisma.user as any).findUnique = stash.userFindUnique;
}

async function errorOf(run: () => Promise<unknown>): Promise<HttpError> {
  try {
    await run();
  } catch (error) {
    return error as HttpError;
  }
  throw new Error("expected an error");
}

describe("lawyer upload validation", () => {
  it("takes a file over 1 GB, which the old presign refuses", () => {
    const files = [{ filename: "big.mp4", contentType: "video/mp4", fileSize: 3 * GB }];
    expect(lawyerPresignSchema.validate({ caseId: "c1", files }).error).to.equal(undefined);
    expect(presignDocumentSchema.validate({ caseId: "c1", files }).error).to.exist;
  });

  it("still refuses unsupported types", () => {
    const files = [{ filename: "run.exe", contentType: "application/octet-stream", fileSize: 1 }];
    expect(lawyerPresignSchema.validate({ files }).error?.message).to.match(/Unsupported file type/);
  });

  it("takes a folder and category per confirmed item", () => {
    const { error } = lawyerConfirmSchema.validate({
      caseId: "c1",
      items: [{ key: "k", name: "a.pdf", fileSize: 3 * GB, folderId: "f1", category: "Evidence" }],
    });
    expect(error).to.equal(undefined);
  });
});

describe("lawyerUploadExpirySeconds", () => {
  it("gives small files an hour and big ones longer, at most a day", () => {
    expect(lawyerUploadExpirySeconds(1024)).to.equal(3601);
    expect(lawyerUploadExpirySeconds(5 * GB)).to.be.greaterThan(3 * 3600);
    expect(lawyerUploadExpirySeconds(1024 * GB)).to.equal(24 * 3600);
  });
});

describe("multipartPartSize", () => {
  it("uses 100 MB parts, larger only to stay within 10,000 parts", () => {
    expect(multipartPartSize(5 * GB)).to.equal(100 * MB);
    expect(Math.ceil((2 * 1024 * GB) / multipartPartSize(2 * 1024 * GB))).to.be.at.most(10_000);
  });
});

describe("LawyerUploadSvc.presign", () => {
  let grants: any[];
  let checkedBytes: number[];

  beforeEach(() => {
    grants = [];
    checkedBytes = [];
    (DocumentSvc as any).assertCanUploadTo = async () => {};
    (StorageQuotaSvc as any).lock = async () => {};
    (StorageQuotaSvc as any).assertCanStore = async (_userId: string, bytes: number) => {
      checkedBytes.push(bytes);
    };
    (s3 as any).getPresignedUploadUrl = async (key: string, _type: string, size: number, expiresIn: number) => `https://s3/${key}?size=${size}&exp=${expiresIn}`;
    (prisma as any).$transaction = async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ documentUploadGrant: { createMany: async ({ data }: { data: any[] }) => grants.push(...data) } });
    (prisma.folder as any).findMany = async () => [{ id: "f1", caseId: "c1", consultationId: null }];
  });
  afterEach(restore);

  it("checks the whole request against the quota and reserves each file", async () => {
    const items = await LawyerUploadSvc.presign(
      scope,
      "u1",
      [
        { filename: "a.pdf", contentType: "application/pdf", fileSize: 60 * MB, folderId: "f1" },
        { filename: "b.pdf", contentType: "application/pdf", fileSize: 30 * MB },
      ],
      "c1",
    );
    expect(items).to.have.length(2);
    expect(checkedBytes).to.deep.equal([90 * MB]);
    expect(grants.map((g) => [g.folderId, g.quotaReserved, g.caseId])).to.deep.equal([["f1", true, "c1"], [null, true, "c1"]]);
    expect(grants[0].key.startsWith("documents/cases/c1/")).to.equal(true);
    expect((items[0] as { uploadUrl: string }).uploadUrl).to.contain(`size=${60 * MB}`);
  });

  it("refuses a folder from another case before signing anything", async () => {
    (prisma.folder as any).findMany = async () => [{ id: "f1", caseId: "c2", consultationId: null }];
    const error = await errorOf(() =>
      LawyerUploadSvc.presign(scope, "u1", [{ filename: "a.pdf", contentType: "application/pdf", fileSize: 1, folderId: "f1" }], "c1"),
    );
    expect(error.statusCode).to.equal(404);
    expect(grants).to.deep.equal([]);
  });

  it("signs a file over 100 MB as a multipart upload, sizing every part", async () => {
    let started = 0;
    (s3 as any).createMultipartUpload = async () => {
      started += 1;
      return "upload-1";
    };
    (s3 as any).getPresignedPartUrl = async (_key: string, _id: string, part: number, size: number) => `part-${part}-${size}`;
    const [item] = await LawyerUploadSvc.presign(scope, "u1", [{ filename: "hearing.mp4", contentType: "video/mp4", fileSize: 250 * MB }], "c1");
    expect(started).to.equal(1);
    expect(item).to.have.property("multipart");
    const { multipart } = item as any;
    expect(multipart.uploadId).to.equal("upload-1");
    expect(multipart.parts.map((p: any) => p.url)).to.deep.equal([`part-1-${100 * MB}`, `part-2-${100 * MB}`, `part-3-${50 * MB}`]);
    expect(checkedBytes).to.deep.equal([250 * MB]);
  });

  it("refuses a file bigger than S3 can store", async () => {
    const error = await errorOf(() =>
      LawyerUploadSvc.presign(scope, "u1", [{ filename: "huge.mp4", contentType: "video/mp4", fileSize: 6 * 1024 * GB }], "c1"),
    );
    expect(error.code).to.equal("FILE_TOO_LARGE");
  });

  it("reserves nothing when the quota refuses", async () => {
    (StorageQuotaSvc as any).assertCanStore = async () => {
      throw new HttpError("full", 413, "STORAGE_LIMIT_REACHED");
    };
    const error = await errorOf(() =>
      LawyerUploadSvc.presign(scope, "u1", [{ filename: "a.pdf", contentType: "application/pdf", fileSize: 1 }], "c1"),
    );
    expect(error.code).to.equal("STORAGE_LIMIT_REACHED");
    expect(grants).to.deep.equal([]);
  });
});

describe("LawyerUploadSvc.confirm", () => {
  afterEach(restore);

  it("confirms without the 1 GB batch check, passing folder and category through", async () => {
    let call: any[] = [];
    (prisma.folder as any).findMany = async () => [{ id: "f1", caseId: "c1", consultationId: null }];
    (DocumentSvc as any).createMany = async (...args: any[]) => {
      call = args;
      return [];
    };
    const items = [{ key: "k", name: "a.pdf", fileSize: 3 * GB, folderId: "f1", category: "Evidence" }];
    await LawyerUploadSvc.confirm(scope, "u1", items, "c1");
    expect(call[2]).to.deep.equal(items);
    expect(call[5]).to.deep.equal({ batchLimit: false });
  });
});

describe("requireLawyer", () => {
  afterEach(restore);

  const run = async (role: string | null) => {
    (prisma.user as any).findUnique = async () => (role ? { role } : null);
    let passed = false;
    const error = await requireLawyer({ user: { userId: "u1" } } as any, {} as any, () => (passed = true)).catch((e) => e);
    return passed ? 200 : (error as HttpError).statusCode;
  };

  it("lets lawyers and admins through and refuses client-app accounts", async () => {
    expect(await run("LAWYER")).to.equal(200);
    expect(await run("ADMIN")).to.equal(200);
    expect(await run("USER")).to.equal(403);
    expect(await run(null)).to.equal(403);
  });
});

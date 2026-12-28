import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import prisma from "../src/lib/prisma";
import * as s3 from "../src/utils/s3";
import DocumentSvc from "../src/services/document.service";
import UploadSvc, { uploadExpirySeconds, multipartPartSize } from "../src/services/upload.service";
import requireLawyer from "../src/middleware/require-lawyer.middleware";
import HttpError from "../src/utils/http-error";
import { clientConfirmSchema, clientPresignSchema, lawyerConfirmSchema, lawyerPresignSchema } from "../src/validation/lawyer-upload.validation";
import { addClientDocumentSchema, presignClientDocumentSchema } from "../src/validation/client-case.validation";
import { CLIENT_DOCUMENT_EXTENSIONS } from "../src/constants";
import { presignDocumentSchema } from "../src/validation/document.validation";

// Folder upload plan, phase 2: the lawyer upload endpoints. Everything below the service is
// stubbed, so these specs touch no database or S3.

const scope = { organizationId: "org1", ownerId: null };
const MB = 1024 ** 2;
const GB = 1024 ** 3;

const stash = {
  assertCanUploadTo: DocumentSvc.assertCanUploadTo,
  createMany: DocumentSvc.createMany,
  grantCreateMany: prisma.documentUploadGrant.createMany,
  presignUrl: s3.getPresignedUploadUrl,
  createMultipart: s3.createMultipartUpload,
  partUrl: s3.getPresignedPartUrl,
  transaction: prisma.$transaction,
  folderFindMany: prisma.folder.findMany,
  userFindUnique: prisma.user.findUnique,
};

function restore() {
  Object.assign(DocumentSvc, { assertCanUploadTo: stash.assertCanUploadTo, createMany: stash.createMany });
  (prisma.documentUploadGrant as any).createMany = stash.grantCreateMany;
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
  it("takes a file over 1 GB, as the old presign now does too", () => {
    const files = [{ filename: "big.mp4", contentType: "video/mp4", fileSize: 3 * GB }];
    expect(lawyerPresignSchema.validate({ caseId: "c1", files }).error).to.equal(undefined);
    expect(presignDocumentSchema.validate({ caseId: "c1", files }).error).to.equal(undefined);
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

describe("client upload validation: no macro-enabled Excel", () => {
  const file = (filename: string) => ({ filename, contentType: "application/octet-stream", fileSize: 1 });

  it("leaves xlsm and xlam out of the client list but keeps every other type", () => {
    expect(CLIENT_DOCUMENT_EXTENSIONS).to.not.include.members(["xlsm"]);
    expect(CLIENT_DOCUMENT_EXTENSIONS).to.not.include.members(["xlam"]);
    expect(CLIENT_DOCUMENT_EXTENSIONS).to.include.members(["pdf", "docx", "xlsx", "jpg", "png", "mp3", "mp4", "txt"]);
  });

  for (const name of ["overtime_calc_macro.xlsm", "addin.XLAM"]) {
    it(`refuses ${name} on the client batch presign and confirm`, () => {
      expect(clientPresignSchema.validate({ files: [file(name)] }).error?.message).to.match(/Unsupported file type/);
      expect(clientConfirmSchema.validate({ items: [{ key: "k", name }] }).error?.message).to.match(/Unsupported file type/);
    });

    it(`refuses ${name} on the client document presign and add`, () => {
      expect(presignClientDocumentSchema.validate(file(name)).error?.message).to.match(/Unsupported file type/);
      expect(addClientDocumentSchema.validate({ key: "k", name }).error?.message).to.match(/Unsupported file type/);
    });
  }

  it("still takes an xlsx from a client, and a lawyer can still upload an xlsm", () => {
    expect(clientPresignSchema.validate({ files: [file("pay.xlsx")] }).error).to.equal(undefined);
    expect(lawyerPresignSchema.validate({ files: [file("model.xlsm")] }).error).to.equal(undefined);
  });
});

describe("uploadExpirySeconds", () => {
  it("gives small files an hour and big ones longer, at most a day", () => {
    expect(uploadExpirySeconds(1024)).to.equal(3601);
    expect(uploadExpirySeconds(5 * GB)).to.be.greaterThan(3 * 3600);
    expect(uploadExpirySeconds(1024 * GB)).to.equal(24 * 3600);
  });
});

describe("multipartPartSize", () => {
  it("uses 100 MB parts, larger only to stay within 10,000 parts", () => {
    expect(multipartPartSize(5 * GB)).to.equal(100 * MB);
    expect(Math.ceil((2 * 1024 * GB) / multipartPartSize(2 * 1024 * GB))).to.be.at.most(10_000);
  });
});

describe("UploadSvc.presign", () => {
  let grants: any[];

  beforeEach(() => {
    grants = [];
    (DocumentSvc as any).assertCanUploadTo = async () => {};
    (s3 as any).getPresignedUploadUrl = async (key: string, _type: string, size: number, expiresIn: number) => `https://s3/${key}?size=${size}&exp=${expiresIn}`;
    (prisma.documentUploadGrant as any).createMany = async ({ data }: { data: any[] }) => grants.push(...data);
    (prisma.folder as any).findMany = async () => [{ id: "f1", caseId: "c1", consultationId: null }];
  });
  afterEach(restore);

  it("records a grant for each file, with its folder, and signs its upload", async () => {
    const items = await UploadSvc.presign(
      scope,
      "u1",
      [
        { filename: "a.pdf", contentType: "application/pdf", fileSize: 60 * MB, folderId: "f1" },
        { filename: "b.pdf", contentType: "application/pdf", fileSize: 30 * MB },
      ],
      "c1",
    );
    expect(items).to.have.length(2);
    expect(grants.map((g) => [g.folderId, g.caseId, g.fileSize])).to.deep.equal([["f1", "c1", 60 * MB], [null, "c1", 30 * MB]]);
    expect(grants[0].key.startsWith("documents/cases/c1/")).to.equal(true);
    expect((items[0] as { uploadUrl: string }).uploadUrl).to.contain(`size=${60 * MB}`);
  });

  it("refuses a folder from another case before signing anything", async () => {
    (prisma.folder as any).findMany = async () => [{ id: "f1", caseId: "c2", consultationId: null }];
    const error = await errorOf(() =>
      UploadSvc.presign(scope, "u1", [{ filename: "a.pdf", contentType: "application/pdf", fileSize: 1, folderId: "f1" }], "c1"),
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
    const [item] = await UploadSvc.presign(scope, "u1", [{ filename: "hearing.mp4", contentType: "video/mp4", fileSize: 250 * MB }], "c1");
    expect(started).to.equal(1);
    expect(item).to.have.property("multipart");
    const { multipart } = item as any;
    expect(multipart.uploadId).to.equal("upload-1");
    expect(multipart.parts.map((p: any) => p.url)).to.deep.equal([`part-1-${100 * MB}`, `part-2-${100 * MB}`, `part-3-${50 * MB}`]);
  });

  it("has no size limit: a 30 GB file is signed like any other", async () => {
    (s3 as any).createMultipartUpload = async () => "upload-2";
    (s3 as any).getPresignedPartUrl = async () => "part";
    const [item] = await UploadSvc.presign(scope, "u1", [{ filename: "hearing.mp4", contentType: "video/mp4", fileSize: 30 * GB }], "c1");
    expect((item as any).multipart.parts).to.have.length(Math.ceil((30 * GB) / (100 * MB)));
    expect(grants).to.have.length(1);
  });
});

describe("UploadSvc.confirm", () => {
  afterEach(restore);

  it("confirms with no size limit, passing folder and category through", async () => {
    let call: any[] = [];
    (prisma.folder as any).findMany = async () => [{ id: "f1", caseId: "c1", consultationId: null }];
    (DocumentSvc as any).createMany = async (...args: any[]) => {
      call = args;
      return [];
    };
    const items = [{ key: "k", name: "a.pdf", fileSize: 3 * GB, folderId: "f1", category: "Evidence" }];
    await UploadSvc.confirm(scope, "u1", items, "c1");
    expect(call[2]).to.deep.equal(items);
    expect(call).to.have.length(5);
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

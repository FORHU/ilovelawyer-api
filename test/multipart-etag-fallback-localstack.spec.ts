import { expect } from "chai";
import { after, before, describe, it } from "mocha";
import prisma from "../src/lib/prisma";
import * as s3 from "../src/utils/s3";
import DocumentSvc from "../src/services/document.service";
import UploadSvc, { UPLOAD_NOT_FINISHED_MESSAGE } from "../src/services/upload.service";
import HttpError from "../src/utils/http-error";
import { MULTIPART_FAIL_COMPLETE_ONCE } from "../src/config";

// Issue #845 against a real S3 API: LocalStack from docker-compose. No database: the upload grant
// is stubbed. Uploads a 100 MB + 1 KB file in two parts through presigned part URLs, then completes
// it with no ETags, as a browser does when the bucket's CORS doesn't expose ETag. Run with
//   MULTIPART_LOCALSTACK=1 AWS_S3_ENDPOINT=http://localhost:4566 AWS_ACCESS_KEY=test \
//   AWS_SECRET_ACCESS_KEY=test AWS_S3_BUCKET=ilovelawyer-local AWS_REGION=ap-southeast-1 \
//   FILE_TOKEN_SECRET=test [MULTIPART_FAIL_COMPLETE_ONCE=1] npx mocha --exit --require ts-node/register test/multipart-etag-fallback-localstack.spec.ts
(process.env.MULTIPART_LOCALSTACK === "1" ? describe : describe.skip)("multipart upload without ETags (LocalStack)", function () {
  this.timeout(120_000);
  const MB = 1024 ** 2;
  const fileSize = 100 * MB + 1024;
  const grants = new Map<string, { key: string; userId: string; fileSize: number; partSize: number | null }>();
  const keys: string[] = [];
  const stash = {
    assertCanUploadTo: DocumentSvc.assertCanUploadTo,
    createMany: prisma.documentUploadGrant.createMany,
    findFirst: prisma.documentUploadGrant.findFirst,
  };

  before(() => {
    expect(["127.0.0.1", "localhost"]).to.include(new URL(process.env.AWS_S3_ENDPOINT!).hostname);
    (DocumentSvc as any).assertCanUploadTo = async () => undefined;
    (prisma.documentUploadGrant as any).createMany = async ({ data }: any) => {
      for (const g of data) grants.set(g.key, { key: g.key, userId: g.userId, fileSize: g.fileSize, partSize: g.partSize });
      return { count: data.length };
    };
    (prisma.documentUploadGrant as any).findFirst = async ({ where }: any) => {
      const g = grants.get(where.key);
      return g && g.userId === where.userId ? g : null;
    };
  });

  after(async () => {
    (DocumentSvc as any).assertCanUploadTo = stash.assertCanUploadTo;
    (prisma.documentUploadGrant as any).createMany = stash.createMany;
    (prisma.documentUploadGrant as any).findFirst = stash.findFirst;
    for (const key of keys) await s3.deleteFromS3(key).catch(() => undefined);
  });

  async function presign() {
    const [item] = (await UploadSvc.presign({ organizationId: "org1", ownerId: null }, "u1", [
      { filename: "big.mp4", contentType: "video/mp4", fileSize },
    ], "c1")) as any[];
    keys.push(item.key);
    expect(item.multipart.parts).to.have.length(2);
    return item as { key: string; multipart: { uploadId: string; partSize: number; parts: { partNumber: number; url: string }[] } };
  }

  async function putPart(url: string, size: number) {
    const res = await fetch(url, { method: "PUT", body: Buffer.alloc(size, 7) });
    expect(res.status).to.equal(200);
  }

  async function errorOf(run: () => Promise<unknown>): Promise<HttpError | undefined> {
    try {
      await run();
    } catch (e) {
      return e as HttpError;
    }
    return undefined;
  }

  /** Completes, taking the one injected SlowDown first when MULTIPART_FAIL_COMPLETE_ONCE is on. */
  async function complete(key: string, uploadId: string, parts: { partNumber: number; etag?: string | null }[]) {
    const first = await errorOf(() => UploadSvc.completeMultipart("u1", key, uploadId, parts));
    if (MULTIPART_FAIL_COMPLETE_ONCE) {
      expect([first?.statusCode, first?.code]).to.deep.equal([503, "MULTIPART_RETRYABLE"]);
      await UploadSvc.completeMultipart("u1", key, uploadId, parts);
    } else if (first) {
      throw first;
    }
  }

  it("completes from ListParts when the browser sends no ETags", async () => {
    const { key, multipart } = await presign();
    await putPart(multipart.parts[0].url, multipart.partSize);
    await putPart(multipart.parts[1].url, fileSize - multipart.partSize);
    await complete(key, multipart.uploadId, [{ partNumber: 1, etag: null }, { partNumber: 2 }]);
    expect(await s3.getObjectSize(key)).to.equal(fileSize);
  });

  it("a replay of complete after S3 already completed it succeeds (response lost)", async () => {
    const { key, multipart } = await presign();
    await putPart(multipart.parts[0].url, multipart.partSize);
    await putPart(multipart.parts[1].url, fileSize - multipart.partSize);
    await complete(key, multipart.uploadId, [{ partNumber: 1 }, { partNumber: 2 }]);
    await UploadSvc.completeMultipart("u1", key, multipart.uploadId, [{ partNumber: 1 }, { partNumber: 2 }]);
    expect(await s3.getObjectSize(key)).to.equal(fileSize);
  });

  (MULTIPART_FAIL_COMPLETE_ONCE ? it : it.skip)("ET06: an injected SlowDown is a 503 that keeps the upload; the same upload id then completes", async () => {
    const { key, multipart } = await presign();
    await putPart(multipart.parts[0].url, multipart.partSize);
    await putPart(multipart.parts[1].url, fileSize - multipart.partSize);
    const first = await errorOf(() => UploadSvc.completeMultipart("u1", key, multipart.uploadId, [{ partNumber: 1 }, { partNumber: 2 }]));
    expect(first?.statusCode).to.equal(503);
    expect(first?.headers).to.deep.equal({ "Retry-After": "2" });
    // Not aborted: S3 still lists both parts under the same upload id.
    expect((await s3.listMultipartParts(key, multipart.uploadId)).map((p) => p.partNumber)).to.deep.equal([1, 2]);
    await UploadSvc.completeMultipart("u1", key, multipart.uploadId, [{ partNumber: 1 }, { partNumber: 2 }]);
    expect(await s3.getObjectSize(key)).to.equal(fileSize);
  });

  it("refuses to complete with a part missing, and aborts the upload", async () => {
    const { key, multipart } = await presign();
    await putPart(multipart.parts[0].url, multipart.partSize);
    let error: HttpError | undefined;
    try {
      await UploadSvc.completeMultipart("u1", key, multipart.uploadId, [{ partNumber: 1, etag: "" }, { partNumber: 2, etag: "" }]);
    } catch (e) {
      error = e as HttpError;
    }
    expect(error?.code).to.equal("MULTIPART_INCOMPLETE");
    expect(error?.message).to.equal(UPLOAD_NOT_FINISHED_MESSAGE.en);
    // Aborted: the upload id is gone, and no object was made.
    let listError: any;
    await s3.listMultipartParts(key, multipart.uploadId).catch((e) => (listError = e));
    expect(listError?.name).to.equal("NoSuchUpload");
    let headError: any;
    await s3.getObjectSize(key).catch((e) => (headError = e));
    expect(headError).to.not.equal(undefined);
  });
});

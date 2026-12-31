import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import { S3Client } from "@aws-sdk/client-s3";
import prisma from "../src/lib/prisma";
import * as s3 from "../src/utils/s3";
import DocumentSvc from "../src/services/document.service";
import UploadSvc, { MULTIPART_RETRY_AFTER_SECONDS, UPLOAD_NOT_FINISHED_MESSAGE, expectedMultipartParts, isTransientS3Error } from "../src/services/upload.service";
import errorHandler from "../src/middleware/error-handler.middleware";
import FilesRepo from "../src/repositories/files.repository";
import DocumentRepo from "../src/repositories/document.repository";
import DocumentExtractionQueue from "../src/queues/document-extraction.queue";
import ClientCaseSvc from "../src/services/client-case.service";
import ClientEvidenceDraftSvc from "../src/services/client-evidence-draft.service";
import ClientUploadCtrl from "../src/controllers/client-upload.controller";
import LawyerUploadCtrl from "../src/controllers/lawyer-upload.controller";
import ClientCaseRepo from "../src/repositories/client-case.repository";
import HttpError from "../src/utils/http-error";
import { runWithRequestContext } from "../src/lib/request-context";
import { lawyerCompleteMultipartSchema, lawyerPresignSchema } from "../src/validation/lawyer-upload.validation";
import { MULTIPART_THRESHOLD_BYTES } from "../src/constants";

// Issue #845: a browser that can't read a part's ETag header (bucket CORS without ExposeHeaders
// ETag) sends the part without one, and the API completes the upload from S3 ListParts. S3 and
// Postgres are stubbed throughout; the LocalStack run is multipart-etag-fallback-localstack.spec.ts.

const MB = 1024 ** 2;
const GB = 1024 ** 3;
const scope = { organizationId: "org1", ownerId: null };

const restores: (() => void)[] = [];
function stub(target: any, key: string, value: unknown) {
  const original = target[key];
  restores.push(() => {
    target[key] = original;
  });
  target[key] = value;
}
function restoreAll() {
  while (restores.length) restores.pop()!();
}

async function errorOf(run: () => Promise<unknown>): Promise<HttpError> {
  try {
    await run();
  } catch (error) {
    return error as HttpError;
  }
  throw new Error("expected an error");
}

function inTenant<T>(tenantCode: string, fn: () => T): T {
  return runWithRequestContext(
    { requestId: "r1", ip: null, userAgent: null, userId: () => "u1", organizationId: () => "org1", tenantCode: () => tenantCode },
    fn,
  );
}

/** A 250 MB upload: three parts, 100 + 100 + 50 MB. */
const FILE_SIZE = 250 * MB;
const noEtags = () => [{ partNumber: 1 }, { partNumber: 2 }, { partNumber: 3 }];
const s3Parts = () => [
  { partNumber: 1, etag: '"s3-1"', size: 100 * MB },
  { partNumber: 2, etag: '"s3-2"', size: 100 * MB },
  { partNumber: 3, etag: '"s3-3"', size: 50 * MB },
];

describe("complete-multipart validation (lawyer and client routes share it)", () => {
  const body = (etag: unknown) => ({ key: "k", uploadId: "u", parts: [{ partNumber: 1, ...(etag === undefined ? {} : { etag }) }] });

  it("accepts a part whose etag is missing, null or empty, as well as a real one", () => {
    for (const etag of [undefined, null, "", '"abc"']) {
      expect(lawyerCompleteMultipartSchema.validate(body(etag)).error, String(etag)).to.equal(undefined);
    }
  });

  it("still requires a part number and refuses duplicates", () => {
    expect(lawyerCompleteMultipartSchema.validate({ key: "k", uploadId: "u", parts: [{ etag: "x" }] }).error).not.to.equal(undefined);
    expect(
      lawyerCompleteMultipartSchema.validate({ key: "k", uploadId: "u", parts: [{ partNumber: 1 }, { partNumber: 1 }] }).error,
    ).not.to.equal(undefined);
  });
});

describe("UploadSvc.completeMultipart", () => {
  let completed: { key: string; uploadId: string; parts: { partNumber: number; etag: string }[] }[];
  let aborted: string[];
  let listed: number;
  let inS3: ReturnType<typeof s3Parts>;
  let grantWhere: any;
  let grant: { key: string; userId: string; fileSize: number; partSize?: number | null };
  let objectSize: number | null;
  let headError: unknown;

  beforeEach(() => {
    grant = { key: "k1", userId: "u1", fileSize: FILE_SIZE, partSize: 100 * MB };
    objectSize = null;
    headError = undefined;
    stub(s3, "getObjectSize", async () => {
      if (headError) throw headError;
      if (objectSize === null) throw Object.assign(new Error("NotFound"), { name: "NotFound", $metadata: { httpStatusCode: 404 } });
      return objectSize;
    });
    completed = [];
    aborted = [];
    listed = 0;
    inS3 = s3Parts();
    grantWhere = undefined;
    stub(prisma.documentUploadGrant, "findFirst", async (args: any) => {
      grantWhere = args.where;
      return args.where.userId === grant.userId && args.where.key === grant.key ? grant : null;
    });
    stub(s3, "completeMultipartUpload", async (key: string, uploadId: string, parts: any[]) => {
      completed.push({ key, uploadId, parts });
    });
    stub(s3, "abortMultipartUpload", async (_key: string, uploadId: string) => {
      aborted.push(uploadId);
    });
    stub(s3, "listMultipartParts", async () => {
      listed += 1;
      return inS3;
    });
  });
  afterEach(restoreAll);

  it("sends the browser's ETags as they are when every part has one, without listing", async () => {
    const parts = [{ partNumber: 1, etag: '"a"' }, { partNumber: 2, etag: '"b"' }, { partNumber: 3, etag: '"c"' }];
    await UploadSvc.completeMultipart("u1", "k1", "up1", parts);
    expect(listed).to.equal(0);
    expect(completed).to.deep.equal([{ key: "k1", uploadId: "up1", parts }]);
    expect(aborted).to.deep.equal([]);
  });

  for (const [label, etag] of [["missing", undefined], ["null", null], ["empty", ""]] as const) {
    it(`completes from S3 ListParts when an etag is ${label}`, async () => {
      const parts = [{ partNumber: 1, etag: '"a"' }, { partNumber: 2, etag }, { partNumber: 3, etag: '"c"' }];
      await UploadSvc.completeMultipart("u1", "k1", "up1", parts as any);
      expect(listed).to.equal(1);
      // Only S3's ETags are used, every part, in order.
      expect(completed[0].parts).to.deep.equal([
        { partNumber: 1, etag: '"s3-1"' },
        { partNumber: 2, etag: '"s3-2"' },
        { partNumber: 3, etag: '"s3-3"' },
      ]);
      expect(aborted).to.deep.equal([]);
    });
  }

  it("completes every signed part from S3 even when the browser sent no ETag at all", async () => {
    await UploadSvc.completeMultipart("u1", "k1", "up1", [{ partNumber: 1 }, { partNumber: 2 }, { partNumber: 3 }]);
    expect(completed[0].parts.map((p) => p.etag)).to.deep.equal(['"s3-1"', '"s3-2"', '"s3-3"']);
  });

  it("fails, aborts and never completes with a gap when S3 is missing a part", async () => {
    inS3 = inS3.filter((p) => p.partNumber !== 2);
    const error = await errorOf(() => UploadSvc.completeMultipart("u1", "k1", "up1", [{ partNumber: 1 }, { partNumber: 2 }, { partNumber: 3 }]));
    expect(error.statusCode).to.equal(409);
    expect(error.code).to.equal("MULTIPART_INCOMPLETE");
    expect(error.message).to.equal(UPLOAD_NOT_FINISHED_MESSAGE.en);
    expect(completed).to.deep.equal([]);
    expect(aborted).to.deep.equal(["up1"]);
  });

  it("fails and aborts when a part in S3 isn't the size it was signed for", async () => {
    inS3[2] = { ...inS3[2], size: 49 * MB };
    const error = await errorOf(() => UploadSvc.completeMultipart("u1", "k1", "up1", [{ partNumber: 1 }, { partNumber: 2 }, { partNumber: 3 }]));
    expect(error.code).to.equal("MULTIPART_INCOMPLETE");
    expect(completed).to.deep.equal([]);
    expect(aborted).to.deep.equal(["up1"]);
  });

  it("fails when the browser names a part the file doesn't have", async () => {
    const error = await errorOf(() => UploadSvc.completeMultipart("u1", "k1", "up1", [{ partNumber: 1 }, { partNumber: 4 }]));
    expect(error.code).to.equal("MULTIPART_INCOMPLETE");
    expect(listed).to.equal(0);
    expect(aborted).to.deep.equal(["up1"]);
  });

  it("fails with a 409 when ListParts says the upload doesn't exist and there is no object, aborting nothing", async () => {
    stub(s3, "listMultipartParts", async () => {
      throw Object.assign(new Error("NoSuchUpload"), { name: "NoSuchUpload" });
    });
    const error = await errorOf(() => UploadSvc.completeMultipart("u1", "k1", "nope", noEtags()));
    expect([error.statusCode, error.code]).to.deep.equal([409, "MULTIPART_INCOMPLETE"]);
    expect(aborted).to.deep.equal([]);
  });

  it("fails and aborts when S3 refuses ListParts (AccessDenied: the role lacks s3:ListMultipartUploadParts)", async () => {
    stub(s3, "listMultipartParts", async () => {
      throw Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
    });
    const error = await errorOf(() => UploadSvc.completeMultipart("u1", "k1", "up1", noEtags()));
    expect([error.statusCode, error.code]).to.deep.equal([409, "MULTIPART_INCOMPLETE"]);
    expect(aborted).to.deep.equal(["up1"]);
  });

  it("an error it doesn't recognise is retryable and keeps the upload", async () => {
    stub(s3, "completeMultipartUpload", async () => {
      throw new TypeError("Cannot read properties of undefined");
    });
    const error = await errorOf(() => UploadSvc.completeMultipart("u1", "k1", "up1", noEtags()));
    expect([error.statusCode, error.code]).to.deep.equal([503, "MULTIPART_RETRYABLE"]);
    expect(aborted).to.deep.equal([]);
  });

  it("S3's 200-with-InternalError on complete is retryable", async () => {
    stub(s3, "completeMultipartUpload", async () => {
      throw Object.assign(new Error("We encountered an internal error."), { name: "InternalError", $metadata: { httpStatusCode: 200 } });
    });
    expect((await errorOf(() => UploadSvc.completeMultipart("u1", "k1", "up1", noEtags()))).statusCode).to.equal(503);
    expect(aborted).to.deep.equal([]);
  });

  it("a second complete of the same upload while the first is running waits for it instead of racing", async () => {
    let release!: () => void;
    let calls = 0;
    stub(s3, "completeMultipartUpload", async (key: string, uploadId: string, sent: any[]) => {
      calls += 1;
      await new Promise<void>((resolve) => (release = resolve));
      completed.push({ key, uploadId, parts: sent });
    });
    const first = UploadSvc.completeMultipart("u1", "k1", "up1", noEtags());
    await new Promise((r) => setImmediate(r));
    const second = UploadSvc.completeMultipart("u1", "k1", "up1", noEtags());
    await new Promise((r) => setImmediate(r));
    release();
    await Promise.all([first, second]);
    expect(calls).to.equal(1);
    expect(completed).to.have.length(1);
    expect(aborted).to.deep.equal([]);
    // Once settled, a later complete runs again (e.g. a replay).
    stub(s3, "completeMultipartUpload", async () => {
      throw Object.assign(new Error("NoSuchUpload"), { name: "NoSuchUpload", $metadata: { httpStatusCode: 404 } });
    });
    objectSize = FILE_SIZE;
    await UploadSvc.completeMultipart("u1", "k1", "up1", noEtags());
  });

  it("aborts when S3 refuses the browser's own ETags too", async () => {
    stub(s3, "completeMultipartUpload", async () => {
      throw Object.assign(new Error("One or more of the specified parts could not be found."), { name: "InvalidPart", $metadata: { httpStatusCode: 400 } });
    });
    const parts = [{ partNumber: 1, etag: '"a"' }, { partNumber: 2, etag: '"bad"' }, { partNumber: 3, etag: '"c"' }];
    const error = await errorOf(() => UploadSvc.completeMultipart("u1", "k1", "up1", parts));
    expect(error.message).to.equal(UPLOAD_NOT_FINISHED_MESSAGE.en);
    expect(aborted).to.deep.equal(["up1"]);
  });

  it("refuses a part list with ETags that leaves a signed part out, and never completes it", async () => {
    const error = await errorOf(() => UploadSvc.completeMultipart("u1", "k1", "up1", [{ partNumber: 1, etag: '"a"' }, { partNumber: 2, etag: '"b"' }]));
    expect(error.code).to.equal("MULTIPART_INCOMPLETE");
    expect(completed).to.deep.equal([]);
    expect(aborted).to.deep.equal(["up1"]);
  });

  const slowDown = () => Object.assign(new Error("Please reduce your request rate."), { name: "SlowDown", $metadata: { httpStatusCode: 503 } });
  const noSuchUpload = () => Object.assign(new Error("The specified upload does not exist."), { name: "NoSuchUpload", $metadata: { httpStatusCode: 404 } });

  for (const [label, parts] of [["with ETags", () => [{ partNumber: 1, etag: '"a"' }, { partNumber: 2, etag: '"b"' }, { partNumber: 3, etag: '"c"' }]], ["without ETags", noEtags]] as const) {
    it(`a SlowDown (503) on complete ${label} is a 503 MULTIPART_RETRYABLE, aborts nothing, and the same upload id completes next time`, async () => {
      let calls = 0;
      stub(s3, "completeMultipartUpload", async (key: string, uploadId: string, sent: any[]) => {
        calls += 1;
        if (calls === 1) throw slowDown();
        completed.push({ key, uploadId, parts: sent });
      });
      const error = await errorOf(() => UploadSvc.completeMultipart("u1", "k1", "up1", parts()));
      expect(error.statusCode).to.equal(503);
      expect(error.code).to.equal("MULTIPART_RETRYABLE");
      expect(error.message).to.equal(UPLOAD_NOT_FINISHED_MESSAGE.en);
      expect(error.headers).to.deep.equal({ "Retry-After": String(MULTIPART_RETRY_AFTER_SECONDS) });
      expect(error.details).to.deep.equal({ retryAfter: MULTIPART_RETRY_AFTER_SECONDS, retryAfterSeconds: MULTIPART_RETRY_AFTER_SECONDS });
      expect(aborted).to.deep.equal([]);
      await UploadSvc.completeMultipart("u1", "k1", "up1", parts());
      expect(completed.map((c) => c.uploadId)).to.deep.equal(["up1"]);
      expect(aborted).to.deep.equal([]);
    });
  }

  it("treats a network error or a 5xx from ListParts as retryable too", async () => {
    stub(s3, "completeMultipartUpload", async () => {
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    });
    expect((await errorOf(() => UploadSvc.completeMultipart("u1", "k1", "up1", noEtags()))).code).to.equal("MULTIPART_RETRYABLE");
    stub(s3, "listMultipartParts", async () => {
      throw Object.assign(new Error("InternalError"), { name: "InternalError", $metadata: { httpStatusCode: 500 } });
    });
    expect((await errorOf(() => UploadSvc.completeMultipart("u1", "k1", "up1", noEtags()))).statusCode).to.equal(503);
    expect(aborted).to.deep.equal([]);
  });

  it("gives the retryable 503 in Korean on the KR tenant", async () => {
    stub(s3, "completeMultipartUpload", async () => {
      throw slowDown();
    });
    const error = await errorOf(() => inTenant("KR", () => UploadSvc.completeMultipart("u1", "k1", "up1", noEtags())));
    expect([error.statusCode, error.message]).to.deep.equal([503, UPLOAD_NOT_FINISHED_MESSAGE.ko]);
  });

  it("sends the 503 with a Retry-After header and the code in the body", () => {
    const sent: any = { headers: {} };
    const res: any = {
      headersSent: false,
      set(h: Record<string, string>) { Object.assign(sent.headers, h); return this; },
      status(code: number) { sent.status = code; return this; },
      json(body: unknown) { sent.body = body; return this; },
    };
    const err = new HttpError("x", 503, "MULTIPART_RETRYABLE", { retryAfter: 2, retryAfterSeconds: 2 });
    err.headers = { "Retry-After": "2" };
    errorHandler(err, { route: { path: "/multipart/complete" } } as any, res, () => undefined);
    expect(sent).to.deep.equal({ headers: { "Retry-After": "2" }, status: 503, body: { message: "x", code: "MULTIPART_RETRYABLE", retryAfter: 2, retryAfterSeconds: 2 } });
  });

  for (const [label, parts] of [["with ETags", () => [{ partNumber: 1, etag: '"a"' }, { partNumber: 2, etag: '"b"' }, { partNumber: 3, etag: '"c"' }]], ["without ETags", noEtags]] as const) {
    it(`a replay ${label} after S3 already completed the upload is a success (NoSuchUpload, object there at the grant's size)`, async () => {
      stub(s3, "completeMultipartUpload", async () => {
        throw noSuchUpload();
      });
      stub(s3, "listMultipartParts", async () => {
        throw noSuchUpload();
      });
      objectSize = FILE_SIZE;
      await UploadSvc.completeMultipart("u1", "k1", "up1", parts());
      expect(aborted).to.deep.equal([]);
    });
  }

  it("a NoSuchUpload with no object, or one of another size, is a definite 409 (nothing left to abort)", async () => {
    stub(s3, "completeMultipartUpload", async () => {
      throw noSuchUpload();
    });
    const parts = [{ partNumber: 1, etag: '"a"' }, { partNumber: 2, etag: '"b"' }, { partNumber: 3, etag: '"c"' }];
    expect((await errorOf(() => UploadSvc.completeMultipart("u1", "k1", "up1", parts))).statusCode).to.equal(409);
    objectSize = FILE_SIZE - 1;
    expect((await errorOf(() => UploadSvc.completeMultipart("u1", "k1", "up2", parts))).code).to.equal("MULTIPART_INCOMPLETE");
    expect(aborted).to.deep.equal([]);
  });

  it("a NoSuchUpload whose object check hits a 503 stays retryable", async () => {
    stub(s3, "completeMultipartUpload", async () => {
      throw noSuchUpload();
    });
    headError = slowDown();
    const error = await errorOf(() => UploadSvc.completeMultipart("u1", "k1", "up1", [{ partNumber: 1, etag: '"a"' }, { partNumber: 2, etag: '"b"' }, { partNumber: 3, etag: '"c"' }]));
    expect(error.statusCode).to.equal(503);
    expect(aborted).to.deep.equal([]);
  });

  it("checks the parts against the part size stored on the grant, not today's constant", async () => {
    grant.partSize = 50 * MB;
    inS3 = [1, 2, 3, 4, 5].map((n) => ({ partNumber: n, etag: `"s${n}"`, size: 50 * MB }));
    await UploadSvc.completeMultipart("u1", "k1", "up1", [1, 2, 3, 4, 5].map((partNumber) => ({ partNumber })));
    expect(completed[0].parts).to.have.length(5);
    grant.partSize = null; // a grant from before partSize was stored: today's 100 MB parts
    expect(expectedMultipartParts(FILE_SIZE, null).map((p) => p.size)).to.deep.equal([100 * MB, 100 * MB, 50 * MB]);
  });

  it("a definite gap (part missing in S3) is a 409 that aborts, never a 503", async () => {
    inS3 = inS3.slice(0, 2);
    const error = await errorOf(() => UploadSvc.completeMultipart("u1", "k1", "up1", noEtags()));
    expect([error.statusCode, error.code]).to.deep.equal([409, "MULTIPART_INCOMPLETE"]);
    expect(aborted).to.deep.equal(["up1"]);
    expect(completed).to.deep.equal([]);
  });

  it("still fails when the abort itself fails, with the same message", async () => {
    inS3 = [];
    stub(s3, "abortMultipartUpload", async () => {
      throw new Error("network");
    });
    const error = await errorOf(() => UploadSvc.completeMultipart("u1", "k1", "up1", noEtags()));
    expect(error.code).to.equal("MULTIPART_INCOMPLETE");
  });

  it("gives the message in Korean on the KR tenant", async () => {
    inS3 = [];
    const error = await errorOf(() => inTenant("KR", () => UploadSvc.completeMultipart("u1", "k1", "up1", noEtags())));
    expect(error.message).to.equal(UPLOAD_NOT_FINISHED_MESSAGE.ko);
    const uk = await errorOf(() => inTenant("UK", () => UploadSvc.completeMultipart("u1", "k1", "up1", noEtags())));
    expect(uk.message).to.equal(UPLOAD_NOT_FINISHED_MESSAGE.en);
  });

  it("keeps the ownership check (#739): another user's key touches no S3 call", async () => {
    const error = await errorOf(() => UploadSvc.completeMultipart("u2", "k1", "up1", [{ partNumber: 1 }]));
    expect(error.statusCode).to.equal(404);
    expect(grantWhere).to.include({ key: "k1", userId: "u2", evidenceDraftId: null, cancelledAt: null });
    expect(listed).to.equal(0);
    expect(completed).to.deep.equal([]);
    expect(aborted).to.deep.equal([]);
  });

  it("is reached from both the lawyer and the client controllers with an etag-less part", async () => {
    stub(ClientCaseRepo, "findById", async (caseId: string, orgId: string) => (caseId === "c1" && orgId === "org1" ? { id: "c1" } : null));
    // Loading a client case also reads its filing reviews (main's client-filing-audit): no conversations here.
    stub(prisma.clientConversation, "findMany", async () => []);
    const res = { statusCode: 0, status(code: number) { this.statusCode = code; return this; }, send() { return this; }, json() { return this; } };
    const body = { key: "k1", uploadId: "up1", parts: [{ partNumber: 1, etag: null }, { partNumber: 2, etag: "" }, { partNumber: 3 }] };
    await LawyerUploadCtrl.completeMultipart({ body, user: { userId: "u1" } } as any, res as any);
    await ClientUploadCtrl.completeMultipart(
      { body, params: { caseId: "c1" }, user: { userId: "u1" }, workspace: { organizationId: "org1", role: "OWNER", tenantCode: "PH" } } as any,
      res as any,
    );
    expect(completed).to.have.length(2);
    expect(completed.every((c) => c.parts.map((p) => p.etag).join() === '"s3-1","s3-2","s3-3"')).to.equal(true);
    expect(res.statusCode).to.equal(204);
  });
});

describe("isTransientS3Error", () => {
  const s3Error = (name: string, status?: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

  it("treats 5xx, throttling and timeouts as transient", () => {
    expect(isTransientS3Error(s3Error("InternalError", 500))).to.equal(true);
    expect(isTransientS3Error(s3Error("SlowDown", 503))).to.equal(true);
    expect(isTransientS3Error(s3Error("TimeoutError"))).to.equal(true);
  });

  it("treats S3 4xx as final, including a skewed clock", () => {
    expect(isTransientS3Error(s3Error("InvalidPart", 400))).to.equal(false);
    expect(isTransientS3Error(s3Error("NoSuchUpload", 404))).to.equal(false);
    expect(isTransientS3Error(s3Error("AccessDenied", 403))).to.equal(false);
    expect(isTransientS3Error(s3Error("RequestTimeTooSkewed", 403))).to.equal(false);
  });

  it("treats S3's named transient errors as transient whatever the status, and anything unrecognised too", () => {
    expect(isTransientS3Error(s3Error("InternalError", 200))).to.equal(true);
    expect(isTransientS3Error(s3Error("ServiceUnavailable", 400))).to.equal(true);
    expect(isTransientS3Error(s3Error("TooManyRequests", 429))).to.equal(true);
    expect(isTransientS3Error(Object.assign(new Error("x"), { code: "ECONNRESET" }))).to.equal(true);
    expect(isTransientS3Error(new Error("boom"))).to.equal(true);
  });
});

describe("listMultipartParts pagination", () => {
  afterEach(restoreAll);

  it("follows NextPartNumberMarker across pages until IsTruncated is false", async () => {
    const markers: (string | undefined)[] = [];
    stub(S3Client.prototype, "send", async (command: any) => {
      const marker = command.input.PartNumberMarker as string | undefined;
      markers.push(marker);
      const start = marker ? Number(marker) + 1 : 1;
      const end = Math.min(start + 999, 2500);
      const Parts = Array.from({ length: end - start + 1 }, (_, i) => ({ PartNumber: start + i, ETag: `"e${start + i}"`, Size: 5 * MB }));
      return { Parts, IsTruncated: end < 2500, NextPartNumberMarker: String(end) };
    });
    const parts = await s3.listMultipartParts("k", "up");
    expect(markers).to.deep.equal([undefined, "1000", "2000"]);
    expect(parts).to.have.length(2500);
    expect(parts[2499]).to.deep.equal({ partNumber: 2500, etag: '"e2500"', size: 5 * MB });
  });

  it("stops on a marker that doesn't advance instead of looping", async () => {
    let calls = 0;
    stub(S3Client.prototype, "send", async () => {
      calls += 1;
      return { Parts: [{ PartNumber: 1, ETag: '"e1"', Size: 1 }], IsTruncated: true, NextPartNumberMarker: "1" };
    });
    const parts = await s3.listMultipartParts("k", "up");
    expect(calls).to.equal(2);
    expect(parts.map((p) => p.partNumber)).to.deep.equal([1, 1]);
  });
});

describe("multipart threshold boundaries", () => {
  let grantRows: any[] = [];
  let started: number;
  let partSizes: number[][];

  beforeEach(() => {
    started = 0;
    partSizes = [];
    grantRows = [];
    stub(DocumentSvc, "assertCanUploadTo", async () => undefined);
    stub(prisma.documentUploadGrant, "createMany", async ({ data }: any) => {
      grantRows.push(...data);
      return { count: data.length };
    });
    stub(s3, "getPresignedUploadUrl", async (key: string) => `single:${key}`);
    stub(s3, "createMultipartUpload", async () => {
      started += 1;
      partSizes.push([]);
      return `upload-${started}`;
    });
    stub(s3, "getPresignedPartUrl", async (_key: string, uploadId: string, part: number, size: number) => {
      partSizes[Number(uploadId.split("-")[1]) - 1][part - 1] = size;
      return `part-${part}`;
    });
  });
  afterEach(restoreAll);

  const presignOne = (fileSize: number) =>
    UploadSvc.presign(scope, "u1", [{ filename: "a.mp4", contentType: "video/mp4", fileSize }], "c1").then((items) => items[0] as any);

  it("the threshold is 100 MB", () => {
    expect(MULTIPART_THRESHOLD_BYTES).to.equal(100 * MB);
  });

  it("just under 100 MB is one PUT", async () => {
    expect(await presignOne(100 * MB - 1)).to.have.property("uploadUrl");
    expect(started).to.equal(0);
  });

  it("exactly 100 MB is one PUT", async () => {
    expect(await presignOne(100 * MB)).to.have.property("uploadUrl");
    expect(started).to.equal(0);
    expect(grantRows[0].partSize).to.equal(null);
  });

  it("stores the signed part size on a multipart grant", async () => {
    const item = await presignOne(250 * MB);
    expect(grantRows[0].partSize).to.equal(item.multipart.partSize);
    expect(grantRows[0].partSize).to.equal(100 * MB);
  });

  it("just over 100 MB is multipart: a 100 MB part and a 1-byte part", async () => {
    const item = await presignOne(100 * MB + 1);
    expect(item.multipart.parts).to.have.length(2);
    expect(partSizes[0]).to.deep.equal([100 * MB, 1]);
    expect(expectedMultipartParts(100 * MB + 1).map((p) => p.size)).to.deep.equal(partSizes[0]);
  });

  it("about 1 GB is multipart in 11 parts, and the ListParts check expects those same sizes", async () => {
    const item = await presignOne(GB);
    expect(item.multipart.parts).to.have.length(11);
    expect(partSizes[0].slice(0, 10).every((s) => s === 100 * MB)).to.equal(true);
    expect(partSizes[0][10]).to.equal(GB - 1000 * MB);
    expect(expectedMultipartParts(GB).map((p) => p.size)).to.deep.equal(partSizes[0]);
  });

  it("3.1 GB across 5 files in one request is accepted: no per-request size limit in the API", async () => {
    const sizes = [GB, GB, 500 * MB, 400 * MB, Math.round(226.4 * MB)];
    const total = sizes.reduce((a, b) => a + b, 0);
    expect(total / GB).to.be.closeTo(3.1, 0.01);
    const files = sizes.map((fileSize, i) => ({ filename: `f${i}.mp4`, contentType: "video/mp4", fileSize }));
    expect(lawyerPresignSchema.validate({ caseId: "c1", files }).error).to.equal(undefined);
    const items = await UploadSvc.presign(scope, "u1", files, "c1");
    expect(items).to.have.length(5);
    expect(items.every((i) => "multipart" in i)).to.equal(true);
  });
});

describe("mobile presign routes stay a single PUT over the multipart threshold", () => {
  let multipartStarted: number;

  beforeEach(() => {
    multipartStarted = 0;
    stub(ClientCaseRepo, "findById", async (caseId: string) => ({ id: caseId }));
    stub(prisma.clientConversation, "findMany", async () => []);
    stub(DocumentSvc, "assertCanUploadTo", async () => undefined);
    stub(prisma.documentUploadGrant, "create", async () => ({}));
    stub(s3, "getPresignedUploadUrl", async (key: string, _type: string, size: number) => `https://s3.example/${key}?size=${size}`);
    stub(s3, "createMultipartUpload", async () => {
      multipartStarted += 1;
      return "never";
    });
  });
  afterEach(restoreAll);

  const workspace = { id: "org1", role: "OWNER", tenantCode: "PH" } as any;
  const big = { filename: "video.mp4", contentType: "video/mp4", fileSize: 500 * MB };

  it("/client/cases/:id/documents/presign returns only { uploadUrl, key } for a 500 MB file", async () => {
    const out = await ClientCaseSvc.presignDocument(workspace, "u1", "c1", big);
    expect(Object.keys(out).sort()).to.deep.equal(["key", "uploadUrl"]);
    expect(out.uploadUrl).to.contain(`size=${500 * MB}`);
    expect(multipartStarted).to.equal(0);
  });

  it("the evidence-drafts presign returns { uploadUrl, key, id } for a 500 MB file", async () => {
    const out = await ClientEvidenceDraftSvc.start(workspace, "u1", "c1", big, "FILE");
    expect(Object.keys(out).sort()).to.deep.equal(["id", "key", "uploadUrl"]);
    expect(multipartStarted).to.equal(0);
  });
});

describe("confirm is the only step that creates a document, once per grant", () => {
  const grants = new Set<string>();
  let documents: number;

  beforeEach(() => {
    grants.clear();
    grants.add("documents/cases/c1/a.mp4");
    documents = 0;
    stub(DocumentSvc, "assertCanUploadTo", async () => undefined);
    stub(s3, "getObjectHead", async () => Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]));
    stub(prisma.documentUploadGrant, "count", async ({ where }: any) => (grants.has(where.key) ? 1 : 0));
    const tx = {
      documentUploadGrant: {
        deleteMany: async ({ where }: any) => ({ count: grants.delete(where.key) ? 1 : 0 }),
      },
    };
    stub(prisma, "$transaction", async (fn: (t: unknown) => unknown) => fn(tx));
    stub(FilesRepo, "createFile", async (rows: unknown[]) => rows.map((_, i) => ({ id: `f${i}`, s3Key: "documents/cases/c1/a.mp4", filename: "a.mp4" })));
    stub(DocumentRepo, "createManyAndReturn", async (rows: unknown[]) => {
      documents += rows.length;
      return rows.map((row: any, i) => ({ id: `d${i}`, ...row }));
    });
    stub(DocumentExtractionQueue, "enqueueMany", () => undefined);
  });
  afterEach(restoreAll);

  it("a second confirm of the same key creates nothing", async () => {
    const items = [{ key: "documents/cases/c1/a.mp4", name: "a.mp4", contentType: "video/mp4", fileSize: FILE_SIZE }];
    await UploadSvc.confirm(scope, "u1", items, "c1");
    const second = await errorOf(() => UploadSvc.confirm(scope, "u1", items, "c1"));
    expect(second.statusCode).to.equal(400);
    expect(documents).to.equal(1);
  });

  it("two confirms racing past the pre-check still create one document: the grant is consumed in the transaction", async () => {
    stub(prisma.documentUploadGrant, "count", async () => 1);
    const items = [{ key: "documents/cases/c1/a.mp4", name: "a.mp4", contentType: "video/mp4", fileSize: FILE_SIZE }];
    const results = await Promise.allSettled([UploadSvc.confirm(scope, "u1", items, "c1"), UploadSvc.confirm(scope, "u1", items, "c1")]);
    expect(results.map((r) => r.status).sort()).to.deep.equal(["fulfilled", "rejected"]);
    expect(documents).to.equal(1);
  });
});

describe("MULTIPART_FAIL_COMPLETE_ONCE can only be turned on locally", function () {
  this.timeout(120_000);

  it("is on only with the flag, outside production, and against a local S3 endpoint", () => {
    // config.ts reads the environment once at load, so each case loads it in its own process.
    const { spawnSync } = require("child_process");
    const flag = (env: Record<string, string | undefined>) => {
      const out = spawnSync(process.execPath, ["-r", "ts-node/register/transpile-only", "-e", "process.stdout.write(String(require('./src/config').MULTIPART_FAIL_COMPLETE_ONCE))"], {
        env: { ...process.env, FILE_TOKEN_SECRET: "x", MULTIPART_FAIL_COMPLETE_ONCE: "1", NODE_ENV: "development", AWS_S3_ENDPOINT: "http://localhost:4566", ...env },
        encoding: "utf8",
      });
      return out.stdout.trim().split(/\r?\n/).pop();
    };
    expect(flag({})).to.equal("true");
    expect(flag({ MULTIPART_FAIL_COMPLETE_ONCE: undefined })).to.equal("false");
    expect(flag({ NODE_ENV: "production" })).to.equal("false");
    expect(flag({ AWS_S3_ENDPOINT: "" })).to.equal("false");
    expect(flag({ AWS_S3_ENDPOINT: "https://s3.eu-west-2.amazonaws.com" })).to.equal("false");
  });
});

describe("the API's CORS lets web apps read Retry-After on a retryable complete", () => {
  it("exposes Retry-After to an allowed origin on the 503", async () => {
    const express = require("express");
    const cors = require("cors");
    const request = require("supertest");
    const { apiCorsOptions } = require("../src/lib/cors-options");
    const app = express()
      .use(cors(apiCorsOptions(["https://uk.ilovelawyer.com", "https://kr-client.ilovelawyer.com"])))
      .post("/complete", (_req: unknown, _res: unknown, next: (e: unknown) => void) => {
        const err = new HttpError(UPLOAD_NOT_FINISHED_MESSAGE.en, 503, "MULTIPART_RETRYABLE", { retryAfter: 2, retryAfterSeconds: 2 });
        err.headers = { "Retry-After": "2" };
        next(err);
      })
      .use(errorHandler);
    for (const origin of ["https://uk.ilovelawyer.com", "https://kr-client.ilovelawyer.com"]) {
      const res = await request(app).post("/complete").set("Origin", origin);
      expect(res.status).to.equal(503);
      expect(res.headers["retry-after"]).to.equal("2");
      expect(res.headers["access-control-allow-origin"]).to.equal(origin);
      expect(res.headers["access-control-expose-headers"]).to.match(/(^|,\s*)Retry-After(,|$)/);
      expect(res.body).to.include({ code: "MULTIPART_RETRYABLE", retryAfter: 2, retryAfterSeconds: 2 });
    }
  });
});

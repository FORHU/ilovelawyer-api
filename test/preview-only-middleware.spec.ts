/** previewOnlyDenyWrites — the server-side half of the invited-lawyer-preview (T6): a previewOnly
 * account's reads pass through untouched, but every non-GET request and every AI_READS GET
 * (a read verb that still spends AI) answers 403. AuthRepo is monkeypatched; no DB. */
import { expect } from "chai";
import { describe, it, afterEach } from "mocha";
import jwt from "jsonwebtoken";
import AuthRepo from "../src/repositories/auth.repository";
import { previewOnlyDenyWrites } from "../src/middleware/preview-only.middleware";
import { ACCESS_TOKEN_SECRET } from "../src/config";

const token = jwt.sign({ userId: "preview-1" }, ACCESS_TOKEN_SECRET);

async function run(method: string, path: string, authorization: string | null = `Bearer ${token}`) {
  let passed: unknown = "not called";
  const req: any = { method, baseUrl: "/api", path, headers: authorization ? { authorization } : {} };
  await previewOnlyDenyWrites(req, {} as any, (err?: unknown) => {
    passed = err ?? null;
  });
  return passed as { code?: string } | null;
}

describe("previewOnlyDenyWrites middleware", () => {
  const originalIsPreviewOnly = AuthRepo.isPreviewOnly;
  afterEach(() => {
    AuthRepo.isPreviewOnly = originalIsPreviewOnly;
  });

  it("refuses every non-GET request from a previewOnly account", async () => {
    AuthRepo.isPreviewOnly = async () => true;
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
      expect(await run(method, "/my-cases/c1/documents")).to.include({ code: "PREVIEW_RESTRICTED" });
    }
  });

  it("refuses an AI_READS GET (/my-cases/:id/export) from a previewOnly account", async () => {
    AuthRepo.isPreviewOnly = async () => true;
    expect(await run("GET", "/my-cases/c1/export")).to.include({ code: "PREVIEW_RESTRICTED" });
  });

  it("lets an ordinary GET through for a previewOnly account", async () => {
    AuthRepo.isPreviewOnly = async () => true;
    expect(await run("GET", "/my-cases/c1/snapshot")).to.equal(null);
    expect(await run("HEAD", "/my-cases/c1/snapshot")).to.equal(null);
  });

  it("lets a non-preview account's writes through", async () => {
    AuthRepo.isPreviewOnly = async () => false;
    expect(await run("POST", "/my-cases/c1/documents")).to.equal(null);
    expect(await run("GET", "/my-cases/c1/export")).to.equal(null);
  });

  it("leaves a request with no or a bad token to the router's own checks", async () => {
    expect(await run("POST", "/my-cases/c1/documents", null)).to.equal(null);
    expect(await run("POST", "/my-cases/c1/documents", "Bearer not-a-token")).to.equal(null);
  });
});

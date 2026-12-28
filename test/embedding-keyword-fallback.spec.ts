/** Search when OpenAI embeddings are unavailable: the out-of-credits error is told apart from a rate
 * limit, embeddings pause for a cool-down instead of retrying, and case search ranks chunks by BM25
 * keywords. No network or database: the SDK method, prisma and the chunk repository are stubbed. */
import { expect } from "chai";
import { describe, it, afterEach } from "mocha";
import OpenAI from "openai";
import prisma from "../src/lib/prisma";
import DocumentChunkRepo from "../src/repositories/document-chunk.repository";
import DocumentChunkSvc from "../src/services/document-chunk.service";
import * as embedding from "../src/utils/embedding";
import { isKeyRefused, isOutOfCredits, isRateLimit } from "../src/utils/embedding";
import { keywordRankedChunkIds, type KeywordChunk } from "../src/utils/keyword-chunk-rank";

const restore: (() => void)[] = [];
function stub(target: any, key: string, value: unknown) {
  const original = target[key];
  restore.push(() => {
    target[key] = original;
  });
  target[key] = value;
}
afterEach(() => {
  while (restore.length) restore.pop()!();
  embedding.resetEmbeddingCooldown();
});

/** An OpenAI SDK error's shape: status, code and type on the error, the body under `error`. */
const openAiError = (status: number, code?: string, type?: string, message = "") =>
  Object.assign(new Error(message), { status, code, type, error: { code, type, message } });

describe("embedding errors", () => {
  it("counts every OpenAI billing 429 as out of credits, not as a rate limit", () => {
    for (const code of ["insufficient_quota", "credit_balance_exhausted", "billing_hard_limit_reached", "project_spend_limit_exceeded"]) {
      const err = openAiError(429, code);
      expect(isOutOfCredits(err), code).to.equal(true);
      expect(isRateLimit(err), code).to.equal(false);
    }
  });

  it("reads type insufficient_quota and the quota message when the code is missing", () => {
    expect(isOutOfCredits(openAiError(429, undefined, "insufficient_quota"))).to.equal(true);
    expect(isOutOfCredits(openAiError(429, undefined, undefined, "You exceeded your current quota, please check your plan"))).to.equal(true);
  });

  it("keeps a plain 429 a rate limit", () => {
    expect(isRateLimit(openAiError(429, "rate_limit_exceeded"))).to.equal(true);
    expect(isRateLimit(openAiError(429))).to.equal(true);
    expect(isOutOfCredits(openAiError(429, "rate_limit_exceeded"))).to.equal(false);
  });

  it("treats 401 and 403 as a refused key, and other statuses as neither", () => {
    expect(isKeyRefused(openAiError(401))).to.equal(true);
    expect(isKeyRefused(openAiError(403))).to.equal(true);
    expect(isKeyRefused(openAiError(500))).to.equal(false);
    expect(isOutOfCredits(openAiError(500, "insufficient_quota"))).to.equal(false);
    expect(isRateLimit(null)).to.equal(false);
  });
});

describe("keywordRankedChunkIds", () => {
  const chunks: KeywordChunk[] = [
    { id: "a1", caseDocumentId: "lease", chunkText: "The tenancy started on 1 March 2025 at a rent of 950 pounds." },
    { id: "a2", caseDocumentId: "lease", chunkText: "The deposit of 1100 pounds is protected with the deposit scheme." },
    { id: "a3", caseDocumentId: "lease", chunkText: "The landlord may deduct cleaning costs from the deposit." },
    { id: "b1", caseDocumentId: "email", chunkText: "The landlord kept 400 pounds of the deposit for repainting." },
    { id: "c1", caseDocumentId: "photos", chunkText: "Kitchen and hallway photos at move out." },
  ];

  it("puts chunks that share the question's words first and drops those that share none", () => {
    const ids = keywordRankedChunkIds(chunks, "deposit deduction repainting", 3, 24);
    expect(ids[0]).to.equal("b1");
    expect(ids).to.include.members(["a2", "a3"]);
    expect(ids).to.not.include("c1");
    expect(ids).to.not.include("a1");
  });

  it("keeps at most perDocumentFloor chunks per document and limit in all", () => {
    expect(keywordRankedChunkIds(chunks, "deposit", 1, 24).filter((id) => id.startsWith("a"))).to.have.length(1);
    expect(keywordRankedChunkIds(chunks, "deposit landlord pounds", 3, 2)).to.have.length(2);
  });

  it("returns nothing for an empty question, no chunks, or no match", () => {
    expect(keywordRankedChunkIds(chunks, "   ", 3, 24)).to.deep.equal([]);
    expect(keywordRankedChunkIds([], "deposit", 3, 24)).to.deep.equal([]);
    expect(keywordRankedChunkIds(chunks, "zzzz", 3, 24)).to.deep.equal([]);
  });
});

describe("embedTexts when OpenAI has no credits", () => {
  it("fails at once with EmbeddingUnavailableError and skips OpenAI during the cool-down", async () => {
    let calls = 0;
    stub((OpenAI as any).Embeddings.prototype, "create", async () => {
      calls++;
      throw openAiError(429, "insufficient_quota", "insufficient_quota", "You exceeded your current quota");
    });

    const first = await embedding.embedTexts(["x"]).catch((err) => err);
    expect(embedding.isEmbeddingUnavailable(first)).to.equal(true);
    expect(first.reason).to.equal("out_of_credits");
    expect(calls, "no retries on an out-of-credits error").to.equal(1);
    expect(embedding.embeddingsPaused()).to.equal(true);

    const second = await embedding.embedTexts(["y"]).catch((err) => err);
    expect(embedding.isEmbeddingUnavailable(second)).to.equal(true);
    expect(calls, "OpenAI not asked again during the cool-down").to.equal(1);
  });
});

describe("DocumentChunkSvc.relevantChunksForCase when the question can't be embedded", () => {
  const rows = (caseDocumentId: string, texts: string[]) =>
    texts.map((chunkText, chunkIndex) => ({ id: `${caseDocumentId}-${chunkIndex}`, caseDocumentId, chunkIndex, chunkText, charCount: chunkText.length, createdAt: new Date() }));

  it("ranks the case's chunks by keywords instead of sending none", async () => {
    stub(prisma.case, "findUnique", async () => ({ organizationId: null }));
    stub(prisma.document, "findMany", async () => [{ id: "email" }, { id: "lease" }]);
    stub(embedding, "embedText", async () => {
      throw new embedding.EmbeddingUnavailableError("out_of_credits");
    });
    stub(DocumentChunkRepo, "findByDocument", async (id: string) =>
      id === "email"
        ? rows("email", ["The landlord kept 400 pounds of the deposit for repainting.", "Thanks, see you Friday."])
        : rows("lease", ["The rent is 950 pounds a month.", "The landlord may deduct cleaning costs from the deposit."]),
    );

    const result = await DocumentChunkSvc.relevantChunksForCase("case-1", "why was the deposit cut for repainting");

    expect(result.caseDocumentIds).to.deep.equal(["email", "lease"]);
    expect(result.caseDocumentChunkIds?.[0]).to.equal("email-0");
    expect(result.caseDocumentChunkIds).to.include("lease-1");
    expect(result.caseDocumentChunkIds).to.not.include("email-1");
  });

  it("sends each document's opening chunks when no keyword matches", async () => {
    stub(prisma.case, "findUnique", async () => ({ organizationId: null }));
    stub(prisma.document, "findMany", async () => [{ id: "lease" }]);
    stub(embedding, "embedText", async () => {
      throw new embedding.EmbeddingUnavailableError("out_of_credits");
    });
    stub(DocumentChunkRepo, "findByDocument", async () => rows("lease", ["The rent is 950 pounds a month."]));
    stub(DocumentChunkRepo, "findIdsByDocument", async () => ["lease-0", "lease-1", "lease-2"]);

    const result = await DocumentChunkSvc.relevantChunksForCase("case-1", "zzzz");

    expect(result.caseDocumentChunkIds).to.deep.equal(["lease-0", "lease-1"]);
  });
});

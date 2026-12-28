/** Indexing while OpenAI embeddings are unavailable: chunks are saved without vectors, search adds
 * keyword picks for those documents, and the backfill fills the vectors in later. No network or
 * database: embedding calls, the chunk repositories, Redis and the usage scope are stubbed. */
import { expect } from "chai";
import { describe, it, afterEach } from "mocha";
import { redis } from "../src/lib/redis";
import DocumentChunkRepo from "../src/repositories/document-chunk.repository";
import TranscriptionChunkRepo from "../src/repositories/transcription-chunk.repository";
import LlmUsageSvc from "../src/services/llm-usage.service";
import * as embedding from "../src/utils/embedding";
import { embedTextsOrDefer } from "../src/utils/embedding-defer";
import { withKeywordPicksForUnembedded } from "../src/utils/keyword-chunk-rank";
import { backfillMissingEmbeddingsOnce } from "../src/queues/embedding-backfill";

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

const unavailable = () => new embedding.EmbeddingUnavailableError("out_of_credits");

describe("embedTextsOrDefer", () => {
  it("answers null and marks the document deferred when embeddings are unavailable, then stops asking", async () => {
    let calls = 0;
    stub(embedding, "embedTexts", async () => {
      calls++;
      throw unavailable();
    });
    const deferred = { embeddings: false };
    expect(await embedTextsOrDefer(["a"], deferred)).to.equal(null);
    expect(deferred.embeddings).to.equal(true);
    expect(await embedTextsOrDefer(["b"], deferred)).to.equal(null);
    expect(calls).to.equal(1);
  });

  it("passes vectors through and rethrows any other error", async () => {
    stub(embedding, "embedTexts", async (texts: string[]) => texts.map(() => [0.1]));
    expect(await embedTextsOrDefer(["a", "b"], { embeddings: false })).to.deep.equal([[0.1], [0.1]]);
    stub(embedding, "embedTexts", async () => {
      throw new Error("bad request");
    });
    const err = await embedTextsOrDefer(["a"], { embeddings: false }).catch((e) => e);
    expect(err.message).to.equal("bad request");
  });
});

describe("withKeywordPicksForUnembedded", () => {
  const row = (id: string, caseDocumentId: string, chunkText: string) => ({ id, caseDocumentId, chunkIndex: 0, chunkText, charCount: chunkText.length, createdAt: new Date() });

  it("adds keyword picks only for documents that still have chunks without vectors", async () => {
    stub(DocumentChunkRepo, "findIdsWithMissingEmbeddings", async () => new Set(["new-upload"]));
    let loaded: string[] = [];
    stub(DocumentChunkRepo, "findByDocument", async (id: string) => {
      loaded.push(id);
      return [row("n1", id, "The landlord kept the deposit for repainting."), row("n2", id, "Unrelated photo caption.")];
    });
    const ids = await withKeywordPicksForUnembedded(["v1", "v2"], ["old", "new-upload"], "deposit repainting", 3, 24);
    expect(ids).to.deep.equal(["v1", "v2", "n1"]);
    expect(loaded).to.deep.equal(["new-upload"]);
  });

  it("returns the vector results as they are when every document has vectors", async () => {
    stub(DocumentChunkRepo, "findIdsWithMissingEmbeddings", async () => new Set());
    stub(DocumentChunkRepo, "findByDocument", async () => {
      throw new Error("should not load chunk text");
    });
    expect(await withKeywordPicksForUnembedded(["v1"], ["old"], "deposit", 3, 24)).to.deep.equal(["v1"]);
  });
});

describe("backfillMissingEmbeddingsOnce", () => {
  function stubStores(chunks: { id: string; chunkText: string }[][]) {
    stub(redis, "setIfAbsent", async () => true);
    stub(redis, "del", async () => undefined);
    stub(LlmUsageSvc, "runInDocumentScope", async (_id: string, fn: () => Promise<unknown>) => fn());
    stub(DocumentChunkRepo, "findDocumentIdsMissingEmbeddings", async () => ["doc-1"]);
    stub(DocumentChunkRepo, "findChunksMissingEmbeddings", async () => chunks.shift() ?? []);
    const written: { id: string; embedding: number[] }[] = [];
    stub(DocumentChunkRepo, "setEmbeddings", async (rows: { id: string; embedding: number[] }[]) => (written.push(...rows), rows.length));
    stub(TranscriptionChunkRepo, "findTranscriptionIdsMissingEmbeddings", async () => []);
    return written;
  }

  it("embeds the missing chunks and writes their vectors", async () => {
    const written = stubStores([[{ id: "c1", chunkText: "first" }, { id: "c2", chunkText: "second" }]]);
    stub(embedding, "embedTexts", async (texts: string[]) => texts.map((_, i) => [i]));
    const result = await backfillMissingEmbeddingsOnce();
    expect(result).to.include({ documents: 1, chunks: 2, stoppedUnavailable: false });
    expect(written).to.deep.equal([{ id: "c1", embedding: [0] }, { id: "c2", embedding: [1] }]);
  });

  it("stops when OpenAI is still out of credits and writes nothing", async () => {
    const written = stubStores([[{ id: "c1", chunkText: "first" }]]);
    stub(embedding, "embedTexts", async () => {
      throw unavailable();
    });
    const result = await backfillMissingEmbeddingsOnce();
    expect(result.stoppedUnavailable).to.equal(true);
    expect(written).to.deep.equal([]);
  });

  it("does nothing while another process holds the run", async () => {
    stubStores([[{ id: "c1", chunkText: "first" }]]);
    stub(redis, "setIfAbsent", async () => false);
    let calls = 0;
    stub(embedding, "embedTexts", async () => (calls++, [[0]]));
    const result = await backfillMissingEmbeddingsOnce();
    expect(result.chunks).to.equal(0);
    expect(calls).to.equal(0);
  });
});

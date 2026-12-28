/** Bedrock embeddings as the second vector set: reading Cohere Embed v4's answer, searching the
 * Bedrock vectors when OpenAI embeddings fail, and the backfill's Bedrock pass. No network or
 * database: the Bedrock calls, the chunk repositories, Redis and the usage scope are stubbed. */
import { expect } from "chai";
import { describe, it, afterEach } from "mocha";
import { redis } from "../src/lib/redis";
import DocumentChunkRepo from "../src/repositories/document-chunk.repository";
import TranscriptionChunkRepo from "../src/repositories/transcription-chunk.repository";
import LlmUsageSvc from "../src/services/llm-usage.service";
import * as bedrock from "../src/utils/bedrock-embedding";
import * as embedding from "../src/utils/embedding";
import * as keywordRank from "../src/utils/keyword-chunk-rank";
import { bedrockDocumentChunkIds, bedrockScopeChunkIds } from "../src/utils/bedrock-search";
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

const vector = (n = 1536) => Array.from({ length: n }, () => 0.01);

describe("readBedrockVectors", () => {
  it("reads a list of lists", () => {
    expect(bedrock.readBedrockVectors({ embeddings: [vector(), vector()] }, 2)).to.have.length(2);
  });

  it("reads vectors keyed by type", () => {
    expect(bedrock.readBedrockVectors({ embeddings: { float: [vector()] } }, 1)).to.have.length(1);
  });

  it("refuses the wrong count or length", () => {
    expect(() => bedrock.readBedrockVectors({ embeddings: [vector()] }, 2)).to.throw(bedrock.BedrockEmbeddingError);
    expect(() => bedrock.readBedrockVectors({ embeddings: [vector(1024)] }, 1)).to.throw(bedrock.BedrockEmbeddingError);
    expect(() => bedrock.readBedrockVectors({}, 1)).to.throw(bedrock.BedrockEmbeddingError);
  });
});

describe("Bedrock search", () => {
  it("answers null without calling Bedrock when Bedrock embeddings are off", async () => {
    let called = false;
    stub(bedrock, "bedrockEmbeddingsEnabled", () => false);
    stub(bedrock, "embedQueryBedrock", async () => {
      called = true;
      return vector();
    });
    expect(await bedrockDocumentChunkIds("doc1", "lease", 10)).to.equal(null);
    expect(called).to.equal(false);
  });

  it("searches the Bedrock vectors of the case, with keyword picks for chunks not yet embedded", async () => {
    const seen: unknown[][] = [];
    stub(bedrock, "bedrockEmbeddingsEnabled", () => true);
    stub(bedrock, "embedQueryBedrock", async () => vector());
    stub(DocumentChunkRepo, "findRelevantByCase", async (...args: unknown[]) => {
      seen.push(args);
      return [{ id: "c1" }, { id: "c2" }];
    });
    stub(keywordRank, "withKeywordPicksForUnembedded", async (ids: string[], _docs: string[], _q: string, _f: number, _l: number, set: string) => {
      expect(set).to.equal("bedrock");
      return [...ids, "k1"];
    });
    expect(await bedrockScopeChunkIds({ caseId: "case1" }, ["doc1"], "lease", 3, 24)).to.deep.equal(["c1", "c2", "k1"]);
    expect(seen[0][0]).to.equal("case1");
    expect(seen[0][5]).to.equal("bedrock");
  });

  it("answers null when Bedrock fails, so the caller ranks by keywords", async () => {
    stub(bedrock, "bedrockEmbeddingsEnabled", () => true);
    stub(bedrock, "embedQueryBedrock", async () => {
      throw new bedrock.BedrockEmbeddingError("down", 503);
    });
    expect(await bedrockDocumentChunkIds("doc1", "lease", 10)).to.equal(null);
  });
});

describe("backfill, Bedrock pass", () => {
  it("fills Bedrock vectors while OpenAI is paused, and leaves the OpenAI set alone", async () => {
    const sets: string[] = [];
    const written: { id: string; embedding: number[] }[][] = [];
    let missing = [{ id: "c1", chunkText: "tenancy deposit" }];
    stub(embedding, "embeddingsPaused", () => true);
    stub(bedrock, "bedrockEmbeddingsEnabled", () => true);
    stub(bedrock, "embedTextsBedrock", async (texts: string[], inputType: string) => {
      expect(inputType).to.equal("search_document");
      return texts.map(() => vector());
    });
    stub(redis, "setIfAbsent", async () => true);
    stub(redis, "del", async () => 1);
    stub(LlmUsageSvc, "runInDocumentScope", async (_id: string, fn: () => Promise<unknown>) => fn());
    stub(DocumentChunkRepo, "findDocumentIdsMissingEmbeddings", async (_limit: number, _client: unknown, set: string) => {
      sets.push(set);
      return ["doc1"];
    });
    stub(DocumentChunkRepo, "findChunksMissingEmbeddings", async () => {
      const rows = missing;
      missing = [];
      return rows;
    });
    stub(DocumentChunkRepo, "setEmbeddings", async (rows: { id: string; embedding: number[] }[], _client: unknown, set: string) => {
      expect(set).to.equal("bedrock");
      written.push(rows);
      return rows.length;
    });
    stub(TranscriptionChunkRepo, "findTranscriptionIdsMissingEmbeddings", async () => []);

    const result = await backfillMissingEmbeddingsOnce();
    expect(sets).to.deep.equal(["bedrock"]);
    expect(written[0].map((r) => r.id)).to.deep.equal(["c1"]);
    expect(result.bedrockChunks).to.equal(1);
    expect(result.documents).to.equal(1);
  });
});

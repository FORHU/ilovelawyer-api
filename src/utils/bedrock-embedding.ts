import {
  AWS_BEARER_TOKEN_BEDROCK,
  BEDROCK_EMBEDDING_MODEL,
  BEDROCK_EMBEDDING_REGION,
  BEDROCK_EMBEDDINGS_ENABLED,
} from "../config";
import { LlmProvider, LlmUsageSource } from "@prisma/client";
import LlmUsageSvc from "../services/llm-usage.service";
import { EMBEDDING_CHAR_CAP } from "./chunking";
import logger from "./logger";
import { maskForAi } from "./personal-number-mask";
import { estimateTokens } from "./token-estimate";

/**
 * The second set of chunk vectors: Cohere Embed v4 on Amazon Bedrock, 1,536 numbers like OpenAI's
 * text-embedding-3-small, stored in CaseDocumentChunk."embeddingBedrock" (and TranscriptionChunk's).
 * Vectors from different models can't be compared, so each set is only ever searched with a
 * question embedded by the same model: OpenAI's column while OpenAI works, this one while OpenAI
 * embeddings are unavailable (no credits or a refused key). The embedding backfill fills this
 * column for every chunk, new and old (queues/embedding-backfill.ts).
 *
 * Off unless BEDROCK_EMBEDDINGS_ENABLED=true and a Bedrock API key (AWS_BEARER_TOKEN_BEDROCK) is
 * set. Calls Bedrock's InvokeModel over HTTPS with that key, so no AWS SDK package is added.
 */

/** Cohere Embed v4 takes at most 96 texts per call. */
const MAX_TEXTS_PER_CALL = 96;
const TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 4;

export type BedrockInputType = "search_document" | "search_query";

export class BedrockEmbeddingError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "BedrockEmbeddingError";
    this.status = status;
  }
}

export function bedrockEmbeddingsEnabled(): boolean {
  return BEDROCK_EMBEDDINGS_ENABLED && !!AWS_BEARER_TOKEN_BEDROCK;
}

/** The name the usage ledger records, as chat-wonder's Bedrock calls are: "bedrock/<model id>". */
export const bedrockEmbeddingModelLabel = () => `bedrock/${BEDROCK_EMBEDDING_MODEL}`;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Reads the float vectors from either response shape the model card shows: a list of lists
 * (`embeddings_floats`), or an object keyed by type (`embeddings_by_type`). */
export function readBedrockVectors(body: unknown, expected: number): number[][] {
  const embeddings = (body as { embeddings?: unknown } | null)?.embeddings;
  const vectors = Array.isArray(embeddings) ? embeddings : (embeddings as { float?: unknown } | undefined)?.float;
  if (!Array.isArray(vectors) || vectors.length !== expected || !vectors.every((v) => Array.isArray(v) && v.length === 1536)) {
    throw new BedrockEmbeddingError("Bedrock embeddings: unexpected response shape");
  }
  return vectors as number[][];
}

async function invoke(texts: string[], inputType: BedrockInputType): Promise<{ vectors: number[][]; inputTokens: number | null }> {
  const url = `https://bedrock-runtime.${BEDROCK_EMBEDDING_REGION}.amazonaws.com/model/${encodeURIComponent(BEDROCK_EMBEDDING_MODEL)}/invoke`;
  const body = JSON.stringify({ input_type: inputType, texts, embedding_types: ["float"], output_dimension: 1536, truncate: "RIGHT" });
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${AWS_BEARER_TOKEN_BEDROCK}`, "Content-Type": "application/json", Accept: "application/json" },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }).catch((err) => {
      if (attempt >= MAX_ATTEMPTS) throw new BedrockEmbeddingError(`Bedrock embeddings: request failed (${(err as Error)?.name ?? "error"})`);
      return null;
    });
    if (response?.ok) {
      const header = response.headers.get("x-amzn-bedrock-input-token-count");
      return { vectors: readBedrockVectors(await response.json(), texts.length), inputTokens: header ? Number(header) : null };
    }
    const status = response?.status;
    // Throttling and server errors are worth another try; a refused request or key is not.
    const retryable = status === undefined || status === 429 || status >= 500;
    if (!retryable || attempt >= MAX_ATTEMPTS) {
      throw new BedrockEmbeddingError(`Bedrock embeddings: HTTP ${status ?? "no response"}`, status);
    }
    await sleep(Math.min(500 * 2 ** (attempt - 1), 8_000));
  }
}

/** Embeds texts with Cohere Embed v4 on Bedrock, 96 at a time. Documents' chunks are embedded with
 * `search_document`, questions with `search_query`, as the model expects. ID numbers are hidden
 * first (maskForAi), as for OpenAI. Usage goes to the ledger as provider BEDROCK. */
export async function embedTextsBedrock(texts: string[], inputType: BedrockInputType): Promise<number[][]> {
  if (!bedrockEmbeddingsEnabled()) throw new BedrockEmbeddingError("Bedrock embeddings are not enabled");
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += MAX_TEXTS_PER_CALL) {
    const input = texts.slice(i, i + MAX_TEXTS_PER_CALL).map((text) => maskForAi(text.trim().slice(0, EMBEDDING_CHAR_CAP)));
    const startedAt = Date.now();
    const { vectors, inputTokens } = await invoke(input, inputType);
    LlmUsageSvc.record({
      provider: LlmProvider.BEDROCK,
      via: "direct",
      model: bedrockEmbeddingModelLabel(),
      feature: inputType === "search_query" ? "embedding:query" : "embedding",
      source: inputTokens !== null ? LlmUsageSource.REPORTED : LlmUsageSource.ESTIMATED,
      inputTokens: inputTokens ?? input.reduce((sum, text) => sum + estimateTokens(text), 0),
      outputTokens: 0,
      durationMs: Date.now() - startedAt,
    });
    out.push(...vectors);
  }
  return out;
}

/** One question, for search while OpenAI embeddings are unavailable. */
export async function embedQueryBedrock(query: string): Promise<number[]> {
  const [vector] = await embedTextsBedrock([query], "search_query");
  if (!vector) throw new BedrockEmbeddingError("Bedrock embeddings: no vector returned");
  logger.info("Search: question embedded with Bedrock", { model: BEDROCK_EMBEDDING_MODEL });
  return vector;
}

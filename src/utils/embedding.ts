import OpenAI from "openai";
import { EMBEDDING_UNAVAILABLE_COOLDOWN_SECONDS, OPENAI_API_KEY } from "../config";
import { EMBEDDING_CHAR_CAP } from "./chunking";
import logger from "./logger";
import LlmUsageSvc from "../services/llm-usage.service";
import { maskForAi } from "./personal-number-mask";

let _client: OpenAI | null = null;

function getClient(): OpenAI {
  // Without an explicit timeout, the SDK default (10 min) plus its own retries let a single
  // stalled batch stretch a document's extraction to tens of minutes with no observable
  // progress — a 30s timeout plus a capped retry count fails fast instead.
  // Rate-limit 429s are retried in embedTexts (the SDK's 3 retries are too short when two
  // large PDFs hit a 5M TPM cap together).
  if (!_client) _client = new OpenAI({ apiKey: OPENAI_API_KEY, timeout: 30_000, maxRetries: 0 });
  return _client;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** OpenAI 429 codes that mean the account can't pay for calls (credits used up, or a spend or usage
 * limit reached), from OpenAI's error codes guide. Waiting a few seconds never helps with these, so
 * they are not rate limits. insufficient_quota and billing_hard_limit_reached are the older codes for
 * the same thing. The same list as forhu-graphify's src/lib/llm-errors.ts. */
export const OUT_OF_CREDIT_CODES = new Set([
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "api_key_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
  "insufficient_quota",
  "billing_hard_limit_reached",
]);
const OUT_OF_CREDIT_TEXT = "exceeded your current quota";

interface OpenAiErrorLike {
  status?: unknown;
  code?: unknown;
  type?: unknown;
  message?: unknown;
  error?: { code?: unknown; type?: unknown; message?: unknown } | null;
}

function errorFields(err: unknown): { status?: number; codes: string[]; message: string } {
  const e = (err && typeof err === "object" ? err : {}) as OpenAiErrorLike;
  const inner = e.error && typeof e.error === "object" ? e.error : {};
  const codes = [e.code, e.type, inner.code, inner.type].filter((v): v is string => typeof v === "string");
  const message = [e.message, inner.message].filter((v): v is string => typeof v === "string").join(" ").toLowerCase();
  return { status: typeof e.status === "number" ? e.status : undefined, codes, message };
}

/** OpenAI's "this account can't pay" error: HTTP 429 with one of OUT_OF_CREDIT_CODES, or the
 * "exceeded your current quota" message OpenAI sends with it. */
export function isOutOfCredits(err: unknown): boolean {
  const { status, codes, message } = errorFields(err);
  if (status !== 429) return false;
  return codes.some((code) => OUT_OF_CREDIT_CODES.has(code)) || message.includes(OUT_OF_CREDIT_TEXT);
}

/** OpenAI refused the key itself (revoked, wrong project, account suspended). Retrying won't help. */
export function isKeyRefused(err: unknown): boolean {
  return errorFields(err).status === 401 || errorFields(err).status === 403;
}

/** A plain rate limit, where waiting and trying again helps. An out-of-credits 429 is not one: it
 * used to be retried 8 times here (about a minute per chat turn) and left documents PENDING as if
 * OpenAI were only busy. */
export function isRateLimit(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  if (isOutOfCredits(err)) return false;
  const { status, codes } = errorFields(err);
  return status === 429 || codes.includes("rate_limit_exceeded");
}

/** Thrown instead of calling OpenAI while embeddings are known to be unavailable (no credits or a
 * refused key). Callers that rank by embedding fall back to BM25 keyword ranking (DocumentChunkSvc),
 * and document extraction leaves the document PENDING so the sweep embeds it once OpenAI works
 * again. */
export class EmbeddingUnavailableError extends Error {
  readonly reason: "out_of_credits" | "key_refused";
  constructor(reason: "out_of_credits" | "key_refused", options?: { cause?: unknown }) {
    super(`Embeddings unavailable: OpenAI ${reason === "out_of_credits" ? "has no credits left" : "refused the API key"}`);
    this.name = "EmbeddingUnavailableError";
    this.reason = reason;
    if (options?.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }
}

export function isEmbeddingUnavailable(err: unknown): err is EmbeddingUnavailableError {
  return err instanceof EmbeddingUnavailableError;
}

/** Per process: after OpenAI says it has no credits (or refuses the key), embedTexts throws
 * EmbeddingUnavailableError straight away for EMBEDDING_UNAVAILABLE_COOLDOWN_SECONDS, so each chat
 * turn doesn't spend a round trip learning it again. The first call after the cool-down tries
 * OpenAI, so embeddings come back on their own once credits are topped up. */
let unavailableUntil = 0;
let unavailableReason: EmbeddingUnavailableError["reason"] = "out_of_credits";

/** True while the cool-down above is running: OpenAI embeddings aren't worth trying right now. */
export function embeddingsPaused(now = Date.now()): boolean {
  return now < unavailableUntil;
}

/** For tests: forgets the cool-down. */
export function resetEmbeddingCooldown(): void {
  unavailableUntil = 0;
  unavailableReason = "out_of_credits";
}

function retryAfterMs(err: unknown, attempt: number): number {
  const e = err as { error?: { message?: string }; message?: string };
  const msg = e.error?.message ?? e.message ?? "";
  const msMatch = msg.match(/try again in (\d+)\s*ms/i);
  if (msMatch) return Math.max(Number(msMatch[1]), 200);
  const secMatch = msg.match(/try again in ([\d.]+)\s*s/i);
  if (secMatch) return Math.max(Math.ceil(Number(secMatch[1]) * 1000), 200);
  return Math.min(500 * 2 ** (attempt - 1), 30_000);
}

export async function embedText(text: string): Promise<number[]> {
  const [embedding] = await embedTexts([text]);
  return embedding;
}

/** Embeds multiple chunks in a single OpenAI request. Callers with many chunks must batch
 * through this insteag one embedText() per chunk — a large document can produce
 * tens of thousands of chunks, and issuing that many concurrent HTTP requests exhausts local
 * sockets and OpenAI's rate limit alike. */
export async function embedTexts(texts: string[]): Promise<number[][]> {
  if (embeddingsPaused()) throw new EmbeddingUnavailableError(unavailableReason);
  // PH ID numbers never reach the embedding model (maskForAi); a KR or UK chat turn's scope picks its own rule.
  const input = texts.map((text) => maskForAi(text.trim().slice(0, EMBEDDING_CHAR_CAP)));
  const maxAttempts = 8;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const startedAt = Date.now();
    try {
      const res = await getClient().embeddings.create({
        model: "text-embedding-3-small",
        input,
      });
      // Real numbers from OpenAI (LlmUsage, epic #399). Only the call that succeeded is recorded;
      // the 429s that were retried above never ran. Embeddings have no output tokens.
      LlmUsageSvc.record({
        provider: "OPENAI",
        via: "direct",
        model: "text-embedding-3-small",
        feature: "embedding",
        source: "REPORTED",
        inputTokens: res.usage?.total_tokens ?? 0,
        outputTokens: 0,
        durationMs: Date.now() - startedAt,
      });
      return res.data.map((d) => d.embedding);
    } catch (err) {
      if (isOutOfCredits(err) || isKeyRefused(err)) {
        unavailableReason = isOutOfCredits(err) ? "out_of_credits" : "key_refused";
        unavailableUntil = Date.now() + EMBEDDING_UNAVAILABLE_COOLDOWN_SECONDS * 1000;
        // Error level so a log alert can page: someone has to top up the OpenAI account or fix the key.
        logger.error("embedTexts: OpenAI embeddings unavailable, using keyword search meanwhile", {
          reason: unavailableReason,
          cooldownSeconds: EMBEDDING_UNAVAILABLE_COOLDOWN_SECONDS,
        });
        throw new EmbeddingUnavailableError(unavailableReason, { cause: err });
      }
      if (!isRateLimit(err) || attempt === maxAttempts) throw err;
      const waitMs = retryAfterMs(err, attempt);
      // Previously silent — a document stuck behind repeated 429s looked identical in the
      // logs to one just taking a while to embed. This is the only place that latency shows up.
      logger.warn("embedTexts: rate limited, retrying", { attempt, maxAttempts, waitMs, chunks: texts.length });
      await sleep(waitMs);
    }
  }

  throw new Error("embedTexts: exhausted retries");
}

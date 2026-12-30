import { currentAiJobSignal } from "../lib/ai-job-abort";
import HttpError from "./http-error";
import { GenerationCancelledError } from "./chatWonder";
import { AiJobTimedOutError } from "./ai-generation-lock.utils";
import logger from "./logger";

/** Waits before the one retry of a pane's Chat Wonder call, longer after a rate limit. */
export const CHAT_WONDER_RETRY_DELAY_MS = 2_000;
export const CHAT_WONDER_RATE_LIMIT_DELAY_MS = 8_000;

// Words in a failure's message that say it was the connection, the server or a limit, not the
// request: Chat Wonder's "[Error] Unknown session." (an expired session) and the OpenAI or
// Bedrock error text it passes on ("Error code: 429", "Request timed out", "Connection error").
const TRANSIENT = /unknown session|timed? ?out|timeout|connection|socket|ECONN|ETIMEDOUT|EAI_AGAIN|EPIPE|rate.?limit|too many requests|\b(408|429|500|502|503|504|529)\b|overloaded|temporar|unavailable|internal server error|bad gateway|closed the stream/i;
const RATE_LIMITED = /rate.?limit|too many requests|\b429\b/i;

type AxiosLike = { isAxiosError?: boolean; code?: string; response?: { status?: number } };

/**
 * Whether a failed Chat Wonder call is worth one more try: a dropped or refused connection, a
 * timeout, a 5xx, a rate limit or an expired session. A request Chat Wonder turned down (a 4xx), a
 * stop (the user's, or the AI job's time limit) and an error in the reply's own handling are not:
 * a second identical call fails the same way and only doubles the wait and the cost (Legal
 * Terminal plan, change 10). Before this, every pane retried on any error.
 */
export function isRetryableChatWonderError(err: unknown): boolean {
  if (err instanceof GenerationCancelledError || err instanceof AiJobTimedOutError) return false;
  if (currentAiJobSignal()?.aborted) return false;
  if (err instanceof HttpError) return err.statusCode >= 500 || err.statusCode === 429 || err.statusCode === 408;
  const axios = err as AxiosLike;
  if (axios?.isAxiosError) {
    if (axios.code === "ERR_CANCELED") return false;
    const status = axios.response?.status;
    if (status === undefined) return true; // no answer at all: network or timeout
    return status >= 500 || status === 429 || status === 408;
  }
  return err instanceof Error && TRANSIENT.test(err.message);
}

function isRateLimited(err: unknown): boolean {
  const status = err instanceof HttpError ? err.statusCode : (err as AxiosLike)?.response?.status;
  return status === 429 || (err instanceof Error && RATE_LIMITED.test(err.message));
}

/** Call in the catch before a pane's one retry: rethrows a failure that isn't worth retrying,
 * otherwise waits a moment (longer after a rate limit) so the retry doesn't land on the same blip. */
export async function beforeChatWonderRetry(err: unknown, delays = { base: CHAT_WONDER_RETRY_DELAY_MS, rateLimited: CHAT_WONDER_RATE_LIMIT_DELAY_MS }): Promise<void> {
  if (!isRetryableChatWonderError(err)) {
    logger.info("Chat Wonder call failed, not retrying", { name: err instanceof Error ? err.name : typeof err });
    throw err;
  }
  const ms = isRateLimited(err) ? delays.rateLimited : delays.base;
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}

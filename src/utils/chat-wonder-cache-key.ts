import { getLlmUsageScope } from "../lib/llm-usage-scope";

/**
 * The OpenAI prompt-cache key Chat Wonder is to send for a call about a case (its
 * ChatRequest.prompt_cache_key, chat-wonder-v2-api prompt_cache.py). A Legal Terminal refresh
 * starts about eight pane calls for one case at once, all opening with the same system prompt;
 * with no key OpenAI spreads them over servers and most pay for the whole prompt again. The same
 * key on every call for the case keeps them on one server, so they can reuse one cached opening
 * (Legal Terminal plan, change 11). The case comes from the call itself or, for a pane
 * generation, from its usage scope (LlmUsageSvc.runInCaseScope). Only the id is sent, never text.
 */
export function promptCacheKeyFor(caseId?: string | null): string | undefined {
  const id = caseId || getLlmUsageScope()?.caseId;
  return id ? `case:${id}` : undefined;
}

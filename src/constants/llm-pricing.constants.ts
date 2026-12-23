/** What an LLM call costs, for LlmUsage.estimatedCostUsd (epic #399).
 *
 * USD per 1,000,000 tokens, keyed by the model name as the provider reports it. A model with no
 * known price is left out, and estimateCostUsd then returns null — an unknown cost is never 0.
 *
 * Sources, all from the project's own spend ledger ("The Terra Ledger", Rev. 10, 10 Oct 2026, and
 * the earlier "Terra Spend Ledger"), not re-checked against the providers today:
 *  - gpt-5.6-terra: $2 in / $0.20 cached in / $12 out. Verified against developers.openai.com when
 *    the ledger was written.
 *  - gpt-5.6-luna: $0.20 in / $1.20 out, from a third-party tracker (anotherwrapper.com). OpenAI's
 *    own pricing page (checked 2026-10-11) lists only gpt-6-luna, so this is UNCONFIRMED there. No
 *    cached-input price is known, so cached tokens are billed as ordinary input (slightly high).
 *  - jev: $0.042 in, output free, from a cost comparison table. Applies to every Jev model version
 *    (key ends in "*", see below).
 *
 *  - deepseek-flash / deepseek-chat (DeepSeek's non-thinking mode) and deepseek-reasoner /
 *    deepseek-pro (thinking mode): read from DeepSeek's own pricing page, 2026-11-19. DeepSeek
 *    bills differently by time of day (UTC off-peak is roughly half price); PEAK rates are used
 *    here so an unknown-time-of-day call is never undercounted, same reasoning as
 *    FREE_CREDIT_UNPRICED_MODEL below. deepseek-chat/deepseek-reasoner were DeepSeek's model
 *    names before 2026-07-24, when they became aliases for the non-thinking/thinking modes of a
 *    newer model family; priced the same as their replacement here since they're the same calls.
 *
 *  - gpt-4o ($2.50 in / $1.25 cached in / $10 out), gpt-4o-mini ($0.15 / $0.075 / $0.60) and
 *    text-embedding-3-small ($0.02 in, no output): read from OpenAI's own model pages,
 *    developers.openai.com/api/docs/models/<model>, on 2026-10-11. The ledger's "ILoveLawyer Model
 *    Audit" artifact agrees on gpt-4o's $2.50 / $10. These pages are not on the main pricing page
 *    (that lists only the newest models), so a future price change must be picked up from them.
 *
 *  - gpt-6-luna ($0.10 in / $0.01 cached in / $0.50 out), gpt-6-astra ($10 in / $1 cached in / $50
 *    out), gpt-6.1-terra ($1 in / $0.05 cached in / $5 out), gpt-5.6-sol ($5 in / $0.50 cached in /
 *    $30 out), gpt-6-sol ($2 in / $0.20 cached in / $10 out), and gpt-6.1-sol ($2 in / $0.10 cached
 *    in / $10 out): read from OpenAI's own model pages, developers.openai.com/docs/models/<model>,
 *    on 2026-12-11. gpt-6-terra does not exist as a model id (confirmed 404 against both the docs
 *    page and a live API call) -- gpt-6.1-terra is its only real "6-series" terra.
 *
 *  - gpt-6.3-astra ($8 in / $0.40 cached in / $40 out; $16 / $0.80 / $60 on a request over 272,000
 *    input tokens): OpenAI's pricing page and model page, read 2026-12-18 (video analysis plan). The
 *    only model with native video analysis (VideoAnalysisSvc); frames and audio bill as input.
 *
 * Any other model has no price, so its cost stays null until one is added.
 *
 * Reasoning tokens bill as output; Chat Wonder's reported completion_tokens is assumed to include
 * them. Add a line here and the cost fills in from then on (it is computed when the row is
 * written, so rows already written keep their null). */
export const PRICES_CHECKED_ON = "2026-10-11";

export interface ModelPrice {
  /** Per 1M input tokens, cached tokens included in the count. */
  input: number;
  /** Per 1M cached input tokens. Omit when unknown or not discounted; cached tokens then bill as input. */
  cachedInput?: number;
  /** Per 1M output tokens. */
  output: number;
  /** A dearer tier for a request over `aboveInputTokens` input tokens, which then bills whole
   * (input and output) at these rates. A row that says which tier its calls were (TokenCounts
   * longContext, from chat-wonder's by_model) is priced at that tier. A row that doesn't is judged
   * by its own input count, which is right for one call; for a row summing several calls it can
   * overcount, never undercount. */
  longContext?: { aboveInputTokens: number; input: number; cachedInput?: number; output: number };
}

/** A key ending in "*" matches every model whose name starts with the text before it. */
export const LLM_PRICES: Record<string, ModelPrice> = {
  "gpt-5.6-terra": { input: 2, cachedInput: 0.2, output: 12 },
  "gpt-5.6-luna": { input: 0.2, output: 1.2 },
  "gpt-4o": { input: 2.5, cachedInput: 1.25, output: 10 },
  "gpt-4o-mini": { input: 0.15, cachedInput: 0.075, output: 0.6 },
  "text-embedding-3-small": { input: 0.02, output: 0 },
  "jev*": { input: 0.042, output: 0 },
  "deepseek-flash": { input: 0.3, cachedInput: 0.006, output: 1.2 },
  "deepseek-chat": { input: 0.3, cachedInput: 0.006, output: 1.2 },
  "deepseek-reasoner": { input: 1.32, cachedInput: 0.044, output: 3.96 },
  "deepseek-pro": { input: 1.32, cachedInput: 0.044, output: 3.96 },
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, output: 0.5 },
  "gpt-6.1-terra": { input: 1, cachedInput: 0.05, output: 5 },
  "gpt-6-astra": { input: 10, cachedInput: 1, output: 50 },
  "gpt-5.6-sol": { input: 5, cachedInput: 0.5, output: 30 },
  "gpt-6-sol": { input: 2, cachedInput: 0.2, output: 10 },
  "gpt-6.1-sol": { input: 2, cachedInput: 0.1, output: 10 },
  "gpt-6.3-astra": {
    input: 8, cachedInput: 0.4, output: 40,
    longContext: { aboveInputTokens: 272_000, input: 16, cachedInput: 0.8, output: 60 },
  },
};

/** The rate an account's unpriced Chat Wonder rows are charged at against its free credit (LlmUsageSvc.chatWonderSpendUsd):
 * the chat model, the dearest in the table, so an unknown cost never undercounts the budget.
 * gpt-6-astra's $50 output rate is now the dearest (gpt-5.6-terra's $12 no longer is). */
export const FREE_CREDIT_UNPRICED_MODEL = "gpt-6-astra";

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  /** A subset of inputTokens. */
  cachedInputTokens?: number | null;
  /** Whether these calls were each over the model's long-context line (ModelPrice.longContext):
   * true or false when the caller knows, null to judge by inputTokens. */
  longContext?: boolean | null;
}

/** The price for a reported model name: an exact key, then the name without a trailing snapshot
 * date ("gpt-5.6-luna-2026-09-01" → "gpt-5.6-luna"), then a "prefix*" key. */
export function findPrice(model: string, prices: Record<string, ModelPrice> = LLM_PRICES): ModelPrice | undefined {
  const name = model.trim().toLowerCase();
  const direct = prices[name] ?? prices[name.replace(/-\d{4}-\d{2}-\d{2}$/, "")];
  if (direct) return direct;
  const wildcard = Object.keys(prices).find((key) => key.endsWith("*") && name.startsWith(key.slice(0, -1)));
  return wildcard ? prices[wildcard] : undefined;
}

/** OpenAI bills Batch API calls at half the listed price. Graphify's backfill reports usage with via "batch". */
export const BATCH_PRICE_FACTOR = 0.5;

/** What a recorded call cost: the listed price, halved for a Batch API call (`via` "batch"). */
export function billedCostUsd(model: string | null | undefined, tokens: TokenCounts, via?: string | null): number | null {
  const cost = estimateCostUsd(model, tokens);
  return cost != null && via === "batch" ? cost * BATCH_PRICE_FACTOR : cost;
}

/** USD for one call, or null when the model is unknown or has no known price. */
export function estimateCostUsd(
  model: string | null | undefined,
  tokens: TokenCounts,
  prices: Record<string, ModelPrice> = LLM_PRICES,
): number | null {
  if (!model) return null;
  const listed = findPrice(model, prices);
  if (!listed) return null;
  const long = tokens.longContext ?? (listed.longContext ? tokens.inputTokens > listed.longContext.aboveInputTokens : false);
  const price = listed.longContext && long ? listed.longContext : listed;
  const cached = Math.min(Math.max(tokens.cachedInputTokens ?? 0, 0), tokens.inputTokens);
  const uncached = tokens.inputTokens - cached;
  const cachedRate = price.cachedInput ?? price.input;
  return (uncached * price.input + cached * cachedRate + tokens.outputTokens * price.output) / 1_000_000;
}

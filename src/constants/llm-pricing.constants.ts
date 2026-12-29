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
 *  - Amazon Bedrock (chat-wonder-v2-api's backup for when OpenAI is out of credits, reported as
 *    "bedrock/<Bedrock model id>"): Global cross-Region inference ("bedrock/global.openai.<model>",
 *    what chat-wonder calls by default) is billed at OpenAI's own Standard rates with no premium;
 *    a geographic profile ("us.", "in.", "eu." ...) or in-Region call costs 10% more. Read from
 *    AWS's Bedrock model cards (docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-*)
 *    on 2026-12-28 for gpt-5.6-luna ($0.20 / $0.02 cached / $1.20), gpt-5.6-terra ($2 / $0.20 /
 *    $12), gpt-6-luna ($0.10 / $0.01 / $0.50), gpt-6-sol ($2 / $0.20 / $10), gpt-6-astra ($10 / $1
 *    / $50), gpt-6.2-astra ($8 / $0.40 / $40) and gpt-6.3-astra ($8 / $0.40 / $40). Any other
 *    Bedrock OpenAI model is priced at this table's OpenAI rate for the same model (the Global
 *    rate, per the same pages), or left null when the table has none. A GovCloud ("us-gov.")
 *    profile is left null. Prices are the short-context rates (272K input tokens or fewer), like
 *    the OpenAI ones above.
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
  /** Per second of video read, for a model billed by video length rather than input tokens
   * (TwelveLabs Pegasus). Added to the token price; TokenCounts.videoSeconds says how many. */
  perVideoSecond?: number;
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
  // Amazon Bedrock, Global cross-Region inference (see the header). Geographic and in-Region
  // profiles are this plus BEDROCK_REGIONAL_PREMIUM, in findPrice.
  "bedrock/global.openai.gpt-5.6-luna": { input: 0.2, cachedInput: 0.02, output: 1.2 },
  "bedrock/global.openai.gpt-5.6-terra": { input: 2, cachedInput: 0.2, output: 12 },
  "bedrock/global.openai.gpt-6-luna": { input: 0.1, cachedInput: 0.01, output: 0.5 },
  "bedrock/global.openai.gpt-6-sol": { input: 2, cachedInput: 0.2, output: 10 },
  "bedrock/global.openai.gpt-6-astra": { input: 10, cachedInput: 1, output: 50 },
  "bedrock/global.openai.gpt-6.2-astra": { input: 8, cachedInput: 0.4, output: 40 },
  "bedrock/global.openai.gpt-6.3-astra": {
    input: 8, cachedInput: 0.4, output: 40,
    // AWS's model card for GPT-6.3 Astra on Bedrock (read 2026-12-28): the same long-context rate
    // as OpenAI's, above 272K input tokens. Video analysis on the Bedrock backup sends frames as
    // images and can pass that line on a long part.
    longContext: { aboveInputTokens: 272_000, input: 16, cachedInput: 0.8, output: 60 },
  },
  // TwelveLabs Pegasus 1.5 on Bedrock: the video analysis backup's sound notes. Billed through AWS
  // Marketplace by seconds of video read and output tokens, with no input-token charge:
  // $0.00049 a second and $7.50 per 1M output tokens, the same on the Global and US profiles. From
  // AWS's price list (offer index) as LiteLLM's Bedrock table carries it (BerriAI/litellm#45477,
  // 2026-10-09); AWS's model card points to the Bedrock pricing page, which didn't show the rate
  // when read on 2026-12-28. Check it there before relying on it.
  "bedrock/global.twelvelabs.pegasus-1-5-v1:0": { input: 0, output: 7.5, perVideoSecond: 0.00049 },
  "bedrock/us.twelvelabs.pegasus-1-5-v1:0": { input: 0, output: 7.5, perVideoSecond: 0.00049 },
};

/** What a Bedrock geographic ("us.", "in.", "eu." ...) or in-Region call costs over the Global rate. */
export const BEDROCK_REGIONAL_PREMIUM = 1.1;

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
  /** Seconds of video read, for a model priced per second (ModelPrice.perVideoSecond). */
  videoSeconds?: number | null;
}

/** The price for a reported model name: an exact key, then the name without a trailing snapshot
 * date ("gpt-5.6-luna-2026-09-01" → "gpt-5.6-luna"), then a Bedrock name priced from its model
 * (findBedrockPrice), then a "prefix*" key. */
export function findPrice(model: string, prices: Record<string, ModelPrice> = LLM_PRICES): ModelPrice | undefined {
  const name = model.trim().toLowerCase();
  const direct = prices[name] ?? prices[name.replace(/-\d{4}-\d{2}-\d{2}$/, "")];
  if (direct) return direct;
  const bedrock = findBedrockPrice(name, prices);
  if (bedrock) return bedrock;
  const wildcard = Object.keys(prices).find((key) => key.endsWith("*") && name.startsWith(key.slice(0, -1)));
  return wildcard ? prices[wildcard] : undefined;
}

/** A Bedrock OpenAI model ("bedrock/[global.|us.|in.|eu. ...]openai.<model>"): the Global price
 * from the table, else OpenAI's own rate for <model> (which is the Global rate), plus
 * BEDROCK_REGIONAL_PREMIUM for a geographic profile or an in-Region call. undefined for anything
 * else, a GovCloud profile included. */
function findBedrockPrice(name: string, prices: Record<string, ModelPrice>): ModelPrice | undefined {
  const match = /^bedrock\/(?:([a-z]+)\.)?openai\.(.+)$/.exec(name);
  if (!match) return undefined;
  const [, scope, model] = match;
  const global = prices[`bedrock/global.openai.${model}`] ?? prices[`bedrock/global.openai.${model.replace(/-\d{4}-\d{2}-\d{2}$/, "")}`] ?? findPrice(model, prices);
  if (!global) return undefined;
  if (scope === "global") return global;
  const scale = (usd: number) => Math.round(usd * BEDROCK_REGIONAL_PREMIUM * 1e6) / 1e6;
  return {
    input: scale(global.input),
    ...(global.cachedInput != null ? { cachedInput: scale(global.cachedInput) } : {}),
    output: scale(global.output),
  };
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
  const video = listed.perVideoSecond ? Math.max(0, tokens.videoSeconds ?? 0) * listed.perVideoSecond : 0;
  return (uncached * price.input + cached * cachedRate + tokens.outputTokens * price.output) / 1_000_000 + video;
}

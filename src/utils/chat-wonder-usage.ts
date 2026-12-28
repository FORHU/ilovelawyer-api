import { LlmProvider } from "@prisma/client";
import { TraceRun } from "../services/trace-collector.service";
import LlmUsageSvc from "../services/llm-usage.service";
import { estimateTokensFromChars } from "./token-estimate";
import { isBedrockModel } from "../constants/ai-model-policy.constants";
import logger from "./logger";

/** Which vendor actually served a model name, for `LlmUsage.provider`. Chat Wonder's own
 * dispatch (model_registry.py's is_deepseek_model) is the source of truth this mirrors --
 * everything it doesn't recognize as deepseek-* is still routed through OpenAI's SDK, so OPENAI
 * stays the default rather than null/unknown. A "bedrock/" name is Chat Wonder's Bedrock backup,
 * so BEDROCK. */
export function providerForModel(model: string | null | undefined): LlmProvider {
  if (isBedrockModel(model)) return LlmProvider.BEDROCK;
  if (model && model.trim().toLowerCase().startsWith("deepseek-")) return LlmProvider.DEEPSEEK;
  return LlmProvider.OPENAI;
}

/** Who a Chat Wonder call is for, passed by the caller (epic #399, #402). Everything is optional
 * except `feature`; an id left out falls back to the call's `trace` run, then to the request
 * context (LlmUsageSvc.record) — a queue or cron run has neither, so its caller names the ids. */
export interface ChatWonderUsageOptions {
  feature: string;
  userId?: string | null;
  organizationId?: string | null;
  caseId?: string | null;
  consultationId?: string | null;
  /** LlmUsage.tenantId, where the caller knows it (video analysis, for its tenant monthly limit). */
  tenantId?: string | null;
}

/** One model's slice of a turn (chat-wonder-v2-api llm_usage.py's `by_model` row) -- a turn can
 * span several models when a CW-7 tool override mid-turn diverts one tool call to a different
 * model than the turn's own default (e.g. a legal_uk turn on gpt-5.6-luna with one
 * legislation_get_section call pinned to deepseek-reasoner). Each entry becomes its own LlmUsage
 * row so that call's real vendor/tokens/decision_source aren't folded into the dominant model's
 * row and lost. */
export interface ReportedUsageByModel {
  model: string | null;
  inputTokens: number;
  cachedInputTokens: number | null;
  outputTokens: number;
  calls: number;
  /** Whether this row's calls were each over the model's long-context line (`long_context`); null
   * when not reported, and the row is then priced by its own input count. */
  longContext?: boolean | null;
  /** Seconds of video this row's calls read (`video_seconds`), for a model priced per second
   * (TwelveLabs Pegasus, the video analysis backup's sound notes); null when not reported. */
  videoSeconds?: number | null;
  routingMode: string | null;
  decisionSource: string | null;
}

/** What Chat Wonder says one turn used (chat-wonder-v2-api#104): the `usage` key of a REST reply,
 * or the `data` of a `{"type":"usage"}` frame. Read by parseReportedUsage. */
export interface ReportedUsage {
  /** The model that took the most input tokens this turn. Null when Chat Wonder didn't name one. */
  model: string | null;
  /** All input tokens, cached ones included. */
  inputTokens: number;
  /** A subset of inputTokens. */
  cachedInputTokens: number | null;
  outputTokens: number;
  /** Research-loop calls. Null when not reported. */
  passCount: number | null;
  /** chat-wonder-v2-api#150 (CW-9): routing_overrides.py's mode for the dominant model this
   * turn ("AUTO"/"MANUAL"/"env"), or null when not reported. */
  routingMode: string | null;
  /** What model_router.py decided for the dominant model this turn ("default" |
   * "race_corrected" | "tool_override" | "manual"), or null when not reported. */
  decisionSource: string | null;
  /** Every model actually used this turn, dominant one included. Empty when `by_model` wasn't
   * reported (an older Chat Wonder) -- recordChatWonderUsage then falls back to one row built
   * from the fields above, same as before this existed. */
  byModel: ReportedUsageByModel[];
}

/** Filled in by streamChatWonderMessageOnce as the call runs, so the one row recorded when it ends
 * can say how much was sent and how many passes Chat Wonder made. Internal: callers don't set it. */
export interface ChatWonderUsageProbe {
  /** Characters of everything sent to the model: the question, the case text, the manifest. */
  inputChars: number;
  /** Characters of the reply. 0 when the call failed. */
  outputChars: number;
  /** Distinct research steps ([TRACE] start frames) Chat Wonder reported. */
  traceStarts: number;
  /** Chat Wonder's own numbers, when its `usage` frame arrived before the call ended. */
  reported?: ReportedUsage;
}

const count = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null);
const str = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

/** Reads Chat Wonder's usage block. Returns undefined — so the caller falls back to its estimate —
 * for anything that is not a usable block: missing, not an object, or without real input and output
 * token counts. Never throws. */
function parseByModelRow(raw: unknown): ReportedUsageByModel | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  const inputTokens = count(row.prompt_tokens);
  const outputTokens = count(row.completion_tokens);
  if (inputTokens === null || outputTokens === null) return undefined;
  const cached = count(row.cached_input_tokens);
  return {
    model: str(row.model),
    inputTokens,
    cachedInputTokens: cached !== null && cached <= inputTokens ? cached : null,
    outputTokens,
    calls: count(row.calls) ?? 1,
    longContext: typeof row.long_context === "boolean" ? row.long_context : null,
    videoSeconds: typeof row.video_seconds === "number" && Number.isFinite(row.video_seconds) && row.video_seconds >= 0 ? row.video_seconds : null,
    routingMode: str(row.routing_mode),
    decisionSource: str(row.decision_source),
  };
}

export function parseReportedUsage(raw: unknown): ReportedUsage | undefined {
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const block = raw as Record<string, unknown>;
    const inputTokens = count(block.prompt_tokens);
    const outputTokens = count(block.completion_tokens);
    if (inputTokens === null || outputTokens === null) return undefined;
    const cached = count(block.cached_input_tokens);
    const byModel = Array.isArray(block.by_model)
      ? block.by_model.map(parseByModelRow).filter((r): r is ReportedUsageByModel => !!r)
      : [];
    return {
      model: str(block.model),
      inputTokens,
      // A cached count above the input count can't be true; drop it rather than record nonsense.
      cachedInputTokens: cached !== null && cached <= inputTokens ? cached : null,
      outputTokens,
      passCount: count(block.pass_count),
      routingMode: str(block.routing_mode),
      decisionSource: str(block.decision_source),
      byModel,
    };
  } catch {
    return undefined;
  }
}

interface FinishedCall {
  usage?: ChatWonderUsageOptions;
  trace?: TraceRun;
  startedAt: number;
  inputChars: number;
  outputChars: number;
  /** Passes after the first: a streamed turn's research steps. Null for a call with no traces. */
  traceStarts: number | null;
  /** Chat Wonder's own numbers, when it sent them. */
  reported?: ReportedUsage;
  success: boolean;
  /** False to record without charging the user (LlmUsage.chargedToUser): a video-analysis retry
   * caused by an empty or cut-off model output. Defaults to true. */
  chargedToUser?: boolean;
  /** One video analysis call (its idempotency key and chat-wonder's call_id for the run that
   * answered): each reported row is then written once (LlmUsage.videoCallKey), however often
   * chat-wonder replays that run's answer. */
  callKey?: string;
}

/** Records the one LlmUsage row for a Chat Wonder call — exactly one per call, whatever its
 * outcome. When Chat Wonder reported its usage (chat-wonder-v2-api#104) the row is REPORTED with
 * its numbers; otherwise it is ESTIMATED, counting characters / 4 of what we sent and got back.
 *
 * The estimate is a LOWER BOUND. Chat Wonder's research loop resends the whole conversation, plus
 * every tool result gathered so far, on each pass, so the input is multiplied by the pass count but
 * still leaves out the tool results; and a call that failed before the reply streamed records no
 * output. A retry is a second call and gets its own row.
 *
 * When both exist the estimate is logged next to the reported numbers, to judge how far older
 * ESTIMATED rows can be trusted (epic #399, #404). */
export function recordChatWonderUsage(call: FinishedCall): void {
  const passCount = call.traceStarts === null ? null : call.traceStarts + 1;
  const estimate = {
    inputTokens: estimateTokensFromChars(call.inputChars) * (passCount ?? 1),
    outputTokens: estimateTokensFromChars(call.outputChars),
  };
  const reported = call.reported;
  const feature = call.usage?.feature ?? call.trace?.source ?? "unknown";
  if (reported) logger.info("LLM usage estimate vs reported", { feature, estimate, reported });
  // Chat Wonder reports usage on every path (chat-wonder-v2-api#104), so a call that succeeded without
  // a report means an older Chat Wonder is running or a path stopped reporting. The row is still an
  // estimate, but it must be visible: it shows up as "Not reported" on the admin page, and here.
  if (!reported && call.success) logger.warn("Chat Wonder call finished without a usage report; recording an estimate", { feature });

  const charged = call.chargedToUser ?? true;
  const keyFor = (i: number) => (call.callKey ? `${call.callKey}:${charged ? "charged" : "uncharged"}:${i}` : undefined);
  const shared = {
    via: "chat-wonder",
    feature,
    source: (reported ? "REPORTED" : "ESTIMATED") as "REPORTED" | "ESTIMATED",
    userId: call.usage?.userId !== undefined ? call.usage.userId : (call.trace?.userId ?? undefined),
    organizationId: call.usage?.organizationId,
    caseId: call.usage?.caseId ?? call.trace?.caseId ?? null,
    consultationId: call.usage?.consultationId ?? null,
    tenantId: call.usage?.tenantId ?? null,
    durationMs: Date.now() - call.startedAt,
    success: call.success,
    chargedToUser: charged,
  };

  // A turn can span more than one model (CW-7: a tool override mid-turn diverts one tool call to
  // a different model than the turn's own default) -- one row per model so each one's real
  // vendor/tokens/decision_source is kept, not folded into the dominant model's row and lost.
  if (reported && reported.byModel.length > 0) {
    for (const [i, row] of reported.byModel.entries()) {
      LlmUsageSvc.record({
        ...shared,
        videoCallKey: keyFor(i),
        provider: providerForModel(row.model),
        model: row.model,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        cachedInputTokens: row.cachedInputTokens,
        longContext: row.longContext,
        videoSeconds: row.videoSeconds ?? null,
        // passCount is a whole-turn count (research-loop iterations), not per-model -- it stays
        // on the dominant row (reported.model) only, so it isn't duplicated across every model's row.
        passCount: row.model === reported.model ? (reported.passCount ?? passCount) : null,
        routingMode: row.routingMode,
        decisionSource: row.decisionSource,
      });
    }
    return;
  }

  LlmUsageSvc.record({
    ...shared,
    videoCallKey: reported ? keyFor(0) : undefined,
    provider: providerForModel(reported?.model),
    model: reported?.model ?? null,
    inputTokens: reported ? reported.inputTokens : estimate.inputTokens,
    outputTokens: reported ? reported.outputTokens : estimate.outputTokens,
    cachedInputTokens: reported?.cachedInputTokens ?? null,
    passCount: reported?.passCount ?? passCount,
    routingMode: reported?.routingMode ?? null,
    decisionSource: reported?.decisionSource ?? null,
  });
}

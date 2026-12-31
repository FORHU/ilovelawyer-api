import axios from "axios";
import { CHAT_WONDER_API_URL, ilovelawyerApiBase } from "../config";
import {
  VIDEO_FINAL_TIMEOUT_MS,
  VIDEO_MODEL,
  VIDEO_SEGMENT_TIMEOUT_MS,
  VIDEO_USAGE_FEATURE,
} from "../constants/video-analysis.constants";
import { billedCostUsd } from "../constants/llm-pricing.constants";
import { ChatWonderUsageOptions, ReportedUsage, parseReportedUsage, recordChatWonderUsage } from "./chat-wonder-usage";
import { documentRouting } from "./chatWonder";
import { maskForAiDeep } from "./personal-number-mask";
import logger from "./logger";

/**
 * ilovelawyer-api's side of chat-wonder-v2-api's two video endpoints (video analysis plan,
 * "chat-wonder-v2-api changes"). Both return
 *
 *   { status: "ok" | "retry_later" | "permanent_failure", retry_after_s?, error?, model,
 *     usage, uncharged_usage? }
 *
 * Each request carries an idempotency_key that stays the same across attempts at the same segment
 * (or final pass), so a call that finished after our timeout can be answered from its result.
 *
 * plus `timeline` (a segment) or `analysis` (the final pass). `usage` is chat-wonder's usual usage
 * block for the gpt-6.3-astra calls the user is charged for. `uncharged_usage`, same shape, is
 * only the calls retried after an empty or cut-off model output: recorded, not charged to the
 * user, and never also counted in `usage`. The job's totals add the two. A request answered from
 * a stored result (the same idempotency_key) made no calls and reports no usage.
 *
 * Both blocks give one `by_model` row per model and price tier: calls whose own input passed
 * gpt-6.3-astra's 272,000-token line in a row with `long_context: true`, the rest with
 * `long_context: false`, so each call is priced at its own tier (estimateCostUsd). chat-wonder
 * retries 429s, 5xx and timeouts itself and answers retry_later only when its own budget runs out.
 */

export type VideoCallStatus = "ok" | "retry_later" | "permanent_failure";

export interface VideoCallTotals {
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

export interface VideoCallResult<T> {
  status: VideoCallStatus;
  value: T | null;
  retryAfterS: number | null;
  error: string | null;
  /** Every gpt-6.3-astra call this request made, charged and uncharged, for the job's totals. */
  totals: VideoCallTotals;
}

/** Who the usage is charged to (the document's owner and organization, and its case). */
export type VideoUsageOwner = Omit<ChatWonderUsageOptions, "feature">;

function totalsOf(usage: ReportedUsage | undefined): VideoCallTotals {
  if (!usage) return { tokensIn: 0, tokensOut: 0, costUsd: 0 };
  // Priced row by row, each at its own tier, the same way the ledger rows are.
  const rows = usage.byModel.length
    ? usage.byModel
    : [{ model: usage.model, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedInputTokens: usage.cachedInputTokens, longContext: null, videoSeconds: null }];
  return {
    tokensIn: usage.inputTokens,
    tokensOut: usage.outputTokens,
    costUsd: rows.reduce(
      (sum, r) => sum + (billedCostUsd(r.model ?? VIDEO_MODEL, { inputTokens: r.inputTokens, outputTokens: r.outputTokens, cachedInputTokens: r.cachedInputTokens, longContext: r.longContext, videoSeconds: r.videoSeconds }) ?? 0),
      0,
    ),
  };
}

function addTotals(a: VideoCallTotals, b: VideoCallTotals): VideoCallTotals {
  return { tokensIn: a.tokensIn + b.tokensIn, tokensOut: a.tokensOut + b.tokensOut, costUsd: a.costUsd + b.costUsd };
}

/** An HTTP failure reaching chat-wonder: always worth retrying later (a 429, a 5xx, a timeout, a
 * deploy). Only chat-wonder's own permanent_failure is permanent. */
function retryAfterFromError(err: unknown): number | null {
  const header = (err as { response?: { headers?: Record<string, string> } })?.response?.headers?.["retry-after"];
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

async function callVideoEndpoint<T>(
  path: string,
  body: Record<string, unknown>,
  timeoutMs: number,
  owner: VideoUsageOwner,
  inputChars: number,
  read: (data: Record<string, unknown>) => T | null,
): Promise<VideoCallResult<T>> {
  const startedAt = Date.now();
  let reported: ReportedUsage | undefined;
  let uncharged: ReportedUsage | undefined;
  let outputChars = 0;
  let success = false;
  try {
    const route = await documentRouting(owner.userId);
    // Every text the model is sent (transcript, timed transcript, case context, timelines, file
    // name, question) is masked as it leaves, as for every other chat-wonder call (maskForAi).
    const { data } = await axios.post(`${CHAT_WONDER_API_URL}${path}`, { ...route.fields, ...maskForAiDeep(body) }, { headers: route.headers, timeout: timeoutMs });
    const payload = (data ?? {}) as Record<string, unknown>;
    reported = parseReportedUsage(payload.usage);
    uncharged = parseReportedUsage(payload.uncharged_usage);
    // A replay (same idempotency_key) makes no new calls, but chat-wonder sends what its first run
    // cost. chat-wonder keeps a result only once that run finished, and the API calls again only
    // when it never got that answer (a timeout, a dropped connection), so the first run was never
    // recorded: record it now. (A crash between getting the answer and saving it would count it
    // twice; that errs toward the monthly limits, not away from them.)
    if (payload.replayed === true) {
      reported = parseReportedUsage(payload.replayed_usage) ?? reported;
      uncharged = parseReportedUsage(payload.replayed_uncharged_usage) ?? uncharged;
    }
    const status: VideoCallStatus =
      payload.status === "retry_later" || payload.status === "permanent_failure" ? payload.status : "ok";
    const value = status === "ok" ? read(payload) : null;
    // An "ok" with nothing in it is a bad answer, not a result: retry it later rather than store it.
    const finalStatus: VideoCallStatus = status === "ok" && value === null ? "retry_later" : status;
    success = finalStatus === "ok";
    outputChars = JSON.stringify(value ?? "").length;
    const retryAfter = Number(payload.retry_after_s);
    return {
      status: finalStatus,
      value: success ? value : null,
      retryAfterS: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
      error: finalStatus === "ok" ? null : typeof payload.error === "string" ? payload.error : `chat-wonder answered ${finalStatus}`,
      totals: addTotals(totalsOf(reported), totalsOf(uncharged)),
    };
  } catch (err) {
    logger.warn("Chat Wonder video call failed", { path, err: (err as Error).message });
    return {
      status: "retry_later",
      value: null,
      retryAfterS: retryAfterFromError(err),
      error: (err as Error).message,
      totals: addTotals(totalsOf(reported), totalsOf(uncharged)),
    };
  } finally {
    // Every call is recorded, whatever its outcome: the charged part as usual, and the retries
    // after a bad model output as their own row, not charged to the user.
    recordChatWonderUsage({
      usage: { ...owner, feature: VIDEO_USAGE_FEATURE },
      startedAt,
      inputChars,
      outputChars,
      traceStarts: null,
      reported,
      success,
    });
    if (uncharged) {
      recordChatWonderUsage({
        usage: { ...owner, feature: VIDEO_USAGE_FEATURE },
        startedAt,
        inputChars: 0,
        outputChars: 0,
        traceStarts: null,
        reported: uncharged,
        success: false,
        chargedToUser: false,
      });
    }
  }
}

/** What chat-wonder needs to fetch one segment's frames and sound. It never gets S3 access or a
 * video file: as everywhere else (the apps' uploads, a document's image), the API hands out
 * short-lived presigned links. For each range the model asks about, chat-wonder calls
 * GET /api/v1/case-document/:caseDocumentId/video-segments/:segmentIndex/media?from=&to=
 * (API key; seconds in the full video) and gets back the frames in that range and the segment's
 * sound, each as a presigned GET link (VideoAnalysisSvc.mediaForRange). */
export interface SegmentMedia {
  caseDocumentId: string;
  segmentIndex: number;
  startSec: number;
  endSec: number;
  frameCount: number;
  fps: number;
  hasAudio: boolean;
  /** For chat-wonder's Bedrock backup, which can't hear the video: the part's lines of the timed
   * transcript ("[hh:mm:ss] Speaker 1: ..." in the full video), masked for the model. */
  timedTranscript: string;
  /** The part's sound notes from an earlier backup run (Pegasus), for a second look or the chat. */
  soundNotes: string | null;
}

export function mediaBody(m: SegmentMedia) {
  return {
    case_document_id: m.caseDocumentId,
    segment_index: m.segmentIndex,
    start_sec: m.startSec,
    end_sec: m.endSec,
    frame_count: m.frameCount,
    fps: m.fps,
    has_audio: m.hasAudio,
    timed_transcript: m.timedTranscript,
    ...(m.soundNotes != null ? { sound_notes: m.soundNotes } : {}),
    // Where Chat Wonder reads this part's frames back from: one Chat Wonder serves dev and
    // production, so it is told which API sent the part (it accepts only ilovelawyer.com addresses).
    ...(ilovelawyerApiBase() ? { api_base: ilovelawyerApiBase() } : {}),
  };
}

/** One part's answer: its timeline, who made it, and on the Bedrock backup whether Pegasus
 * described its sound and those notes (kept with the part). */
export interface SegmentResult {
  timeline: string;
  provider: "openai" | "bedrock";
  hasSoundNotes: boolean | null;
  soundNotes: string | null;
}

export function readSegmentResult(data: Record<string, unknown>): SegmentResult | null {
  if (typeof data.timeline !== "string" || !data.timeline.trim()) return null;
  const provider = data.provider === "bedrock" ? "bedrock" : "openai";
  return {
    timeline: data.timeline.trim(),
    provider,
    hasSoundNotes: provider === "bedrock" ? data.sound === true : null,
    soundNotes: provider === "bedrock" && typeof data.sound_notes === "string" ? data.sound_notes : null,
  };
}

export interface SegmentRequest {
  media: SegmentMedia;
  index: number;
  startSec: number;
  endSec: number;
  filename: string;
  /** A question about the segment (the chat tool). Omitted for the pipeline's own timeline. */
  question?: string;
  /** `<jobId>:<segmentIndex>`: the same for every attempt at a segment, so chat-wonder can answer a
   * retry after a timeout with the result (or at least the usage) of a call that did finish. */
  idempotencyKey?: string;
}

/** POST /api/legal/analyze-video-segment: a factual timeline of one segment, with timestamps
 * already shifted by start_sec to match the full video. While OpenAI is out of credits chat-wonder
 * makes it on its Bedrock backup (frames, the timed transcript, Pegasus's sound notes) and says so:
 * `provider`, `sound`, `sound_notes`. Pegasus's usage comes in the same usage block, as its own
 * by_model row with `video_seconds`. */
export function analyzeVideoSegment(req: SegmentRequest, owner: VideoUsageOwner): Promise<VideoCallResult<SegmentResult>> {
  return callVideoEndpoint(
    "/api/legal/analyze-video-segment",
    {
      media: mediaBody(req.media),
      index: req.index,
      start_sec: req.startSec,
      end_sec: req.endSec,
      filename: req.filename,
      ...(req.question ? { question: req.question } : {}),
      ...(req.idempotencyKey ? { idempotency_key: req.idempotencyKey } : {}),
    },
    VIDEO_SEGMENT_TIMEOUT_MS,
    owner,
    req.filename.length + (req.question?.length ?? 0),
    readSegmentResult,
  );
}

export interface FinalAnalysisRequest {
  timelines: { index: number; startSec: number; endSec: number; timeline: string }[];
  transcript: string;
  caseContext: string;
  /** Each segment's frames and sound, in segment order, for the second look at key moments. */
  media: SegmentMedia[];
  filename: string;
  /** `<jobId>:final`, as for a segment. */
  idempotencyKey?: string;
}

/** POST /api/legal/final-video-analysis: one analysis of the whole video (summary, sequence of
 * events, people/vehicles/objects, key moments, audio against picture, gaps and limits). */
export function finalVideoAnalysis(req: FinalAnalysisRequest, owner: VideoUsageOwner): Promise<VideoCallResult<string>> {
  const timelines = req.timelines.map((t) => ({ index: t.index, start_sec: t.startSec, end_sec: t.endSec, timeline: t.timeline }));
  return callVideoEndpoint(
    "/api/legal/final-video-analysis",
    {
      timelines,
      transcript: req.transcript,
      case_context: req.caseContext,
      segments_media: req.media.map(mediaBody),
      filename: req.filename,
      ...(req.idempotencyKey ? { idempotency_key: req.idempotencyKey } : {}),
    },
    VIDEO_FINAL_TIMEOUT_MS,
    owner,
    JSON.stringify(timelines).length + req.transcript.length + req.caseContext.length,
    (data) => (typeof data.analysis === "string" && data.analysis.trim() ? data.analysis.trim() : null),
  );
}

import type { AudioOverviewLanguage } from "@prisma/client";
import type { DraftRequest } from "../types/draft-request";
import { maskForAi } from "./personal-number-mask";
import type { CaseDamagesChatContext } from "../services/damage-claim.service";
import axios from "axios";
import WebSocket from "ws";
import { routingTenantHeaders } from "./routing-tenant-headers";
import { runInAiMaskScope } from "../lib/ai-mask-scope";
import { currentAiJobSignal } from "../lib/ai-job-abort";
import { resolveLawyerTierPin } from "../lib/lawyer-tier-action";
import { CHAT_WONDER_API_URL, CHAT_WONDER_WS_URL } from "../config";
import HttpError from "./http-error";
import { promptCacheKeyFor } from "./chat-wonder-cache-key";
import logger from "./logger";
import TraceCollectorSvc, { TraceRun } from "../services/trace-collector.service";
import type { TraceSource } from "../constants/trace.constants";
import { traceRunAnalysisLanguage } from "./case-analysis-language";
import prisma from "../lib/prisma";
import { isTenantCode, TenantCode } from "../types/tenant-code";
import { ChatWonderUsageOptions, ChatWonderUsageProbe, ReportedUsage, parseReportedUsage, recordChatWonderUsage } from "./chat-wonder-usage";
import {
  SESSION_RETRIES,
  RETRY_DELAY_MS,
  LEGAL_TAG,
  LEGAL_TAG_UK,
  LEGAL_TAG_KR,
  MINDMAP_RULE,
  STRUCTURED_DATA_WAIT_MS,
  CHAT_WONDER_SESSION_TIMEOUT_MS,
  CHAT_WONDER_REST_TIMEOUT_MS,
  CHAT_WONDER_VISION_TIMEOUT_MS,
  CASE_FULL_TEXT_INLINE_CHARS,
  OMIT_EMBEDDING_RANKING,
} from "../constants";
import DocumentChunkRepo from "../repositories/document-chunk.repository";
import DocumentRepo from "../repositories/document.repository";
import { registerTurnDocuments } from "../services/case-document-callback-scope.service";
import { embedText } from "./embedding";
import { keywordChunkIdsForDocuments, withKeywordPicksForUnembedded } from "./keyword-chunk-rank";
import { bedrockDocumentChunkIds } from "./bedrock-search";
import { getPresignedGetUrl } from "./s3";
import {
  parseStructuredDataPayload,
  parseMindMapDataPayload,
  parseAudioOverviewPayload,
  parseReasoningPayload,
  parseDecisionsPayload,
  parseConfidencePayload,
  parseTraceFrame,
  ConfidencePayload,
  MindMapItem,
  TimelineItem,
  AudioOverviewTurn,
  ReasoningExplanation,
  DecisionRecordsPayload,
  TraceStep,
} from "./response-parser";

/** The panes that send the case text in their own prompt and want a tagged JSON block back: they
 * ask Chat Wonder for one plain model call (short prompt, no tools, an output cap) instead of the
 * full legal research agent (Legal Terminal plan, change 9; chat-wonder-v2-api light_extraction.py).
 * Grounded panes and those that need legal judgment (strategy, findings, theory, cross-examination,
 * red team) are not here and keep the full agent. */
export const LIGHT_EXTRACTION_SOURCES: ReadonlySet<TraceSource> = new Set<TraceSource>([
  "witnessExtract", "claimExtract", "damagesExtract", "citationGround", "theoryDiff", "witnessScoring", "caseScenes", "caseEvents",
]);

/** Whether a call asks for light extraction: when it says so, or when it is one of those panes'
 * calls (by its trace) and attaches no case documents, which the full agent would fetch with tools. */
export function wantsLightExtraction(opts: { lightExtraction?: boolean; trace?: TraceRun } | undefined, caseDocumentIds?: string[]): boolean {
  if (opts?.lightExtraction !== undefined) return opts.lightExtraction;
  return !!opts?.trace && LIGHT_EXTRACTION_SOURCES.has(opts.trace.source) && !caseDocumentIds?.length;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface CaseDocumentGrounding {
  caseDocumentIds: string[];
  caseDocumentChunkIds?: string[];
  /** false: never inline the whole case (fullTextsFor) for this call, for a caller whose prompt
   * already carries the excerpt pack (see PANE_FULL_TEXT_INLINE). Default: inline when it fits. */
  inlineFullText?: boolean;
}

// As many chunks as findRelevantByDocument's default, for the keyword fallback below.
const KEYWORD_DOCUMENT_CHUNK_LIMIT = 10;

/** Chunk ids to send Chat Wonder for a given (document, question) pair. Embeds the
 * user's question and ranks this document's chunks by cosine similarity — this is what
 * actually uses the `embedding` column each chunk was stored with. If embedding/similarity
 * search fails (OpenAI out of credits, a refused key, an outage), ranks the chunks by keywords
 * (BM25, keyword-chunk-rank.ts); with no keyword match, every chunk in chunkIndex order — a
 * degraded but still-correct result, never a broken chat turn. */
async function relevantChunkIdsFor(caseDocumentId: string, query: string): Promise<string[]> {
  try {
    const queryEmbedding = await embedText(query);
    const vectorIds = await DocumentChunkRepo.findRelevantByDocument(caseDocumentId, queryEmbedding);
    // A document indexed during an OpenAI outage has chunks without vectors until the backfill.
    return await withKeywordPicksForUnembedded(vectorIds, [caseDocumentId], query, KEYWORD_DOCUMENT_CHUNK_LIMIT, KEYWORD_DOCUMENT_CHUNK_LIMIT)
      .catch(() => vectorIds);
  } catch {
    // Bedrock embeddings when they're on (bedrock-search.ts), then keywords.
    const bedrockIds = await bedrockDocumentChunkIds(caseDocumentId, query, KEYWORD_DOCUMENT_CHUNK_LIMIT);
    if (bedrockIds?.length) return bedrockIds;
    const keywordIds = await keywordChunkIdsForDocuments(
      [caseDocumentId],
      query,
      KEYWORD_DOCUMENT_CHUNK_LIMIT,
      KEYWORD_DOCUMENT_CHUNK_LIMIT,
    ).catch(() => [] as string[]);
    return keywordIds.length ? keywordIds : DocumentChunkRepo.findIdsByDocument(caseDocumentId);
  }
}

/** Every attached document's id/name/category, regardless of whether its chunks were selected
 * into this turn's context — see docs/adr/0005. Lets chat-wonder-v2-api tell the model an
 * exhibit exists (and fetch it on demand via get_case_document) even when it didn't make the
 * relevance/budget cut. Best-effort: a lookup failure returns [] rather than failing the turn. */
async function manifestFor(caseDocumentIds: string[], tenantCode?: TenantCode): Promise<{ id: string; name: string; category: string | null }[]> {
  if (!caseDocumentIds.length) return [];
  try {
    const docs = await DocumentRepo.findManifestByIds(caseDocumentIds);
    return docs.map((d) => ({ id: d.id, name: maskForAi(d.name, tenantCode), category: d.category ? maskForAi(d.category, tenantCode) : null }));
  } catch (err) {
    logger.warn("Chat Wonder case document manifest lookup failed", { err });
    return [];
  }
}

/** Every attached document's full text when the whole case fits CASE_FULL_TEXT_INLINE_CHARS,
 * else [] (chat-wonder then relies on the manifest + on-demand get_case_document as before).
 * Best-effort like manifestFor: a lookup failure returns []. */
export async function fullTextsFor(
  caseDocumentIds: string[],
  manifest: { id: string; name: string; category: string | null }[],
): Promise<{ id: string; name: string; text: string }[]> {
  if (!caseDocumentIds.length) return [];
  try {
    // One character past the inline limit is enough to tell a document is too big to inline.
    const texts = await DocumentChunkRepo.findFullTextsByDocuments(caseDocumentIds, {
      maxCharsPerDocument: CASE_FULL_TEXT_INLINE_CHARS + 1,
      maxTotalChars: CASE_FULL_TEXT_INLINE_CHARS,
    });
    let total = 0;
    for (const t of texts.values()) total += t.length;
    if (total === 0 || total > CASE_FULL_TEXT_INLINE_CHARS) {
      logger.info("Chat Wonder case documents not inlined whole", { documents: texts.size, chars: total, limit: CASE_FULL_TEXT_INLINE_CHARS });
      return [];
    }
    const names = new Map(manifest.map((m) => [m.id, m.name]));
    return caseDocumentIds
      .filter((id) => texts.has(id))
      .map((id) => ({ id, name: names.get(id) ?? "", text: texts.get(id) as string }));
  } catch (err) {
    logger.warn("Chat Wonder case document full-text lookup failed", { err });
    return [];
  }
}

function normalizeGrounding(
  grounding?: CaseDocumentGrounding | string,
): CaseDocumentGrounding | undefined {
  if (!grounding) return undefined;
  if (typeof grounding === "string") {
    return { caseDocumentIds: [grounding] };
  }
  if (!grounding.caseDocumentIds?.length) return undefined;
  return grounding;
}

/** A post-answer extra Chat Wonder can run after `__END__` (chat-wonder-v2-api's ChatRequest.extras):
 * "structured_data" (timeline and map), "reasoning" (the AI Reasoning pane's explanation) and
 * "decisions" (decision records). Each is one more model call the caller waits on. */
export type ChatWonderExtra = "structured_data" | "reasoning" | "decisions";

/** The extras to ask Chat Wonder for. A traced pane generation (`trace` set: witness scoring, case
 * strategy, red team, ...) only reads the reasoning, which closes its AI Reasoning pane entry; the
 * timeline and decision records are read by lawyer chat alone (ChatSvc), which passes traceTurnId,
 * not `trace`, and so keeps them all. Undefined sends nothing, which Chat Wonder reads as "all". */
export function paneExtras(opts?: { extras?: ChatWonderExtra[]; trace?: unknown }): ChatWonderExtra[] | undefined {
  if (opts?.extras) return opts.extras;
  return opts?.trace ? ["reasoning"] : undefined;
}

export async function callChatWonderRest(
  prompt: string,
  sessionId: string,
  grounding?: CaseDocumentGrounding | string,
  // Routes to chat-wonder-v2-api's `legal_uk` persona (its own UK tool whitelist and prompt)
  // instead of the PH-only default — see the_server.py::process_persona.
  tenantCode?: TenantCode,
  /** `trace` records this call for the AI Reasoning pane (see TraceCollectorSvc), the same as
   * streamChatWonderMessage's opts.trace, and closes it with the reply's "why this answer". */
  opts?: {
    audience?: "clients" | "lawyers";
    replyLanguage?: string;
    /** Sent as `analysis_language` (see streamChatWonderMessage's). Omitted on a traced run, a
     * KR case's own language is sent, so the AI Reasoning pane follows the workspace language. */
    analysisLanguage?: string;
    trace?: TraceRun;
    /** Who the usage row for this call is for (LlmUsage, epic #399). Defaults to `trace`'s source,
     * case and user, then "unknown". */
    usage?: ChatWonderUsageOptions;
    /** Sent as `skip_legal_verify` (see streamChatWonderMessage's): no verify→refine round and, on
     * UK, no forced research call. For evidence-only calls whose prompt cites no law (contradiction
     * scan, case outlook). Chat Wonder builds before chat-wonder-v2-api fix/rest-chat-skip-verify
     * read it on /chat-stream only, so it changes nothing there. */
    skipLegalVerify?: boolean;
  },
): Promise<{ response?: string; intermediate_response?: string; source_metadata?: unknown; reasoning?: ReasoningExplanation }> {
  prompt = maskForAi(prompt, tenantCode);
  const resolved = normalizeGrounding(grounding);
  const payload: {
    client_app: boolean;
    case_id?: string;
    session_id: string;
    user_input: string;
    case_document_ids?: string[];
    case_document_chunk_ids?: string[];
    case_document_manifest?: { id: string; name: string; category: string | null }[];
    // Wire field name is `jurisdiction` — chat-wonder-v2-api's own contract (the_server.py::
    // process_persona), unrelated to our internal TenantCode rename.
    jurisdiction?: TenantCode;
    reply_language?: string;
    analysis_language?: string;
    trace_turn_id?: string;
    skip_legal_verify?: boolean;
    extras?: ChatWonderExtra[];
    prompt_cache_key?: string;
  } = {
    client_app: opts?.audience === "clients",
    session_id: sessionId,
    user_input: prompt,
  };
  if (tenantCode) payload.jurisdiction = tenantCode;
  if (opts?.replyLanguage) payload.reply_language = opts.replyLanguage;
  const analysisLanguage = opts?.analysisLanguage ?? (await traceRunAnalysisLanguage(opts?.trace, tenantCode));
  if (analysisLanguage) payload.analysis_language = analysisLanguage;
  const caseId = opts?.usage?.caseId ?? opts?.trace?.caseId;
  if (caseId) payload.case_id = caseId;
  const promptCacheKey = promptCacheKeyFor(caseId);
  if (promptCacheKey) payload.prompt_cache_key = promptCacheKey;
  if (opts?.trace) payload.trace_turn_id = opts.trace.turnId;
  if (opts?.skipLegalVerify) payload.skip_legal_verify = true;
  const extras = paneExtras(opts);
  if (extras) payload.extras = extras;
  // Lets Chat Wonder pull chunks itself via GET /api/v1/case-document/:caseDocumentId
  // instead of us inlining the full document text into the prompt. Chunk ids are ranked
  // by embedding similarity when not already provided — see relevantChunkIdsFor.
  // Always send case_document_ids (including []) so chat-wonder replaces session-scoped
  // active_case_documents instead of keeping docs from a previous case/consultation.
  payload.case_document_ids = resolved?.caseDocumentIds ?? [];
  // Chat Wonder reads these back through GET /api/v1/case-document/:id - remember exactly which
  // ids we handed it, so that callback can refuse any other id (case-document-callback-scope).
  await registerTurnDocuments(payload.case_document_ids);
  if (resolved) {
    const chunkIds = OMIT_EMBEDDING_RANKING
      ? []
      : resolved.caseDocumentChunkIds ??
        (resolved.caseDocumentIds.length === 1
          ? await relevantChunkIdsFor(resolved.caseDocumentIds[0], prompt)
          : []);
    if (chunkIds.length) payload.case_document_chunk_ids = chunkIds;
    payload.case_document_manifest = await manifestFor(resolved.caseDocumentIds, tenantCode);
  }


  const pin = opts?.audience === "clients" ? null : await resolveLawyerTierPin(tenantCode);
  // Subscribed before the call goes out (chat-wonder fans trace events out live, with no replay).
  const collector = opts?.trace ? await TraceCollectorSvc.startRun(opts.trace, sessionId) : undefined;
  let reasoning: ReasoningExplanation | undefined;
  const startedAt = Date.now();
  let success = false;
  let reply = "";
  let reported: ReportedUsage | undefined;
  try {
    const { data } = await axios.post(`${CHAT_WONDER_API_URL}${pin ? "/chat/tier" : "/chat"}`, payload, {
      headers: { ...routingTenantHeaders(pin?.tenant ?? tenantCode, opts?.audience ?? "lawyers"), ...(pin && { "x-routing-tier": pin.header }) },
      timeout: CHAT_WONDER_REST_TIMEOUT_MS,
    });

    reasoning = data?.reasoning ?? undefined;
    success = true;
    reply = String(data?.response ?? data?.intermediate_response ?? "");
    reported = parseReportedUsage(data?.usage);
    return data;
  } finally {
    logger.info("Chat Wonder REST turn", { sessionId, jurisdiction: tenantCode, path: pin ? "/chat/tier" : "/chat",
      model: pin?.model ?? reported?.model, inputChars: prompt.length, outputChars: reply.length, elapsedMs: Date.now() - startedAt, success });
    // The one usage row for this call (LlmUsage). REST turns report no [TRACE] frames, so no passes.
    if (!pin) recordChatWonderUsage({
      usage: opts?.usage,
      trace: opts?.trace,
      startedAt,
      inputChars: prompt.length + (payload.case_document_manifest ? JSON.stringify(payload.case_document_manifest).length : 0),
      outputChars: reply.length,
      traceStarts: null,
      reported,
      success,
    });
    await collector?.stop(reasoning);
  }
}

export async function getChatWonderSessionId(): Promise<string> {
  for (let attempt = 1; attempt <= SESSION_RETRIES; attempt++) {
    try {
      const { data } = await axios.get(`${CHAT_WONDER_API_URL}/session-id`, {
        timeout: CHAT_WONDER_SESSION_TIMEOUT_MS,
      });
      if (!data?.session_id) {
        throw new Error("Chat Wonder returned no session_id");
      }
      return data.session_id;
    } catch {
      if (attempt < SESSION_RETRIES) {
        await sleep(RETRY_DELAY_MS * attempt);
      }
    }
  }

  throw new HttpError("Could not initialize chat session. Chat Wonder may be unreachable.", 503);
}

/** AI-assigned category for an uploaded case document — a short, free-form label Chat
 * Wonder picks itself (no fixed taxonomy, never user-supplied). Best-effort: any failure
 * (Chat Wonder unreachable, malformed response) returns null rather than throwing, so a
 * categorization miss never fails the extraction pipeline that calls this alongside it. */
export async function documentRouting(userId?: string | null) {
  const user = userId && await prisma.user.findUnique({ where: { id: userId }, select: { role: true, tenant: { select: { code: true } } } });
  if (!user || !isTenantCode(user.tenant?.code)) return { fields: {}, headers: {} };
  const client = user.role === "USER";
  return { fields: { client_app: client, jurisdiction: user.tenant.code }, headers: routingTenantHeaders(user.tenant.code, client ? "clients" : "lawyers") };
}

export async function categorizeDocument(
  text: string,
  filename: string,
  /** Who the usage row is for; its feature is always "documentCategorize". */
  usage?: Omit<ChatWonderUsageOptions, "feature">,
  /** The language the label is written in ("ko" for a Korean case); left out, Chat Wonder writes English. */
  language?: string,
  /** #929: the case's AI folder names, so the label reuses one when the document is that kind, and
   * whether the file is a photo or other image. */
  context?: { existingCategories?: string[]; isImage?: boolean },
): Promise<string | null> {
  const startedAt = Date.now();
  let category = "";
  let success = false;
  let reported: ReportedUsage | undefined;
  try {
    const route = await documentRouting(usage?.userId);
    const { data } = await axios.post(`${CHAT_WONDER_API_URL}/api/legal/categorize-document`, {
      text: maskForAi(text, route.fields.jurisdiction ?? null), filename: maskForAi(filename, route.fields.jurisdiction ?? null), ...route.fields,
      ...(language ? { language } : {}),
      ...(context?.existingCategories?.length
        ? { existing_categories: context.existingCategories.map((name) => maskForAi(name, route.fields.jurisdiction ?? null)) }
        : {}),
      ...(context?.isImage ? { is_image: true } : {}),
    }, { headers: route.headers, timeout: CHAT_WONDER_REST_TIMEOUT_MS });
    category = typeof data?.category === "string" ? data.category.trim() : "";
    success = true;
    reported = parseReportedUsage(data?.usage);
    return category || null;
  } catch (err) {
    logger.warn("Chat Wonder document categorization failed", { err });
    return null;
  } finally {
    recordChatWonderUsage({
      usage: { ...usage, feature: "documentCategorize" },
      startedAt,
      inputChars: text.length + filename.length,
      outputChars: category.length,
      traceStarts: null,
      reported,
      success,
    });
  }
}

/** Vision-description fallback for an uploaded photo Textract found no text in — see
 * DocumentExtractionSvc.processDocument, which calls this only after OCR already came back
 * empty on an image. Best-effort: any failure (Chat Wonder unreachable, no description) returns
 * null rather than throwing, so a description miss falls through to the pre-existing
 * filename-based placeholder, not a failure. */
export async function describeImage(
  s3Key: string,
  filename: string,
  usage?: Omit<ChatWonderUsageOptions, "feature">,
): Promise<string | null> {
  const startedAt = Date.now();
  let description = "";
  let success = false;
  let reported: ReportedUsage | undefined;
  try {
    const imageUrl = await getPresignedGetUrl(s3Key);
    const route = await documentRouting(usage?.userId);
    const { data } = await axios.post(
      `${CHAT_WONDER_API_URL}/api/legal/describe-image`,
      {
        ...route.fields, image_url: imageUrl,
        filename,
      },
      { headers: route.headers, timeout: CHAT_WONDER_VISION_TIMEOUT_MS },
    );
    description = typeof data?.description === "string" ? data.description.trim() : "";
    success = true;
    reported = parseReportedUsage(data?.usage);
    return description || null;
  } catch (err) {
    logger.warn("Chat Wonder image description failed", { err });
    return null;
  } finally {
    recordChatWonderUsage({
      usage: { ...usage, feature: "documentImageDescribe" },
      startedAt,
      inputChars: filename.length,
      outputChars: description.length,
      traceStarts: null,
      reported,
      success,
    });
  }
}

export interface EvidenceFacts {
  isEmailScreenshot: boolean;
  facts: { sender: string | null; date: string | null; amount: string | null; agreement: string | null } | null;
  description: string | null;
}

/** #159: the structured counterpart to describeImage for an image that's an email or message
 * screenshot — sender/date/amount/what-was-agreed instead of a free-text description. Same
 * best-effort contract as describeImage: any failure returns null, never throws, so a failed
 * extraction falls back to the pre-existing vision-description/placeholder path rather than
 * failing the document's extraction. */
export async function extractEvidenceFacts(
  s3Key: string,
  filename: string,
  usage?: Omit<ChatWonderUsageOptions, "feature">,
): Promise<EvidenceFacts | null> {
  const startedAt = Date.now();
  let outputChars = 0;
  let success = false;
  let reported: ReportedUsage | undefined;
  try {
    const imageUrl = await getPresignedGetUrl(s3Key);
    const route = await documentRouting(usage?.userId);
    const { data } = await axios.post(
      `${CHAT_WONDER_API_URL}/api/legal/extract-evidence-facts`,
      { ...route.fields, image_url: imageUrl, filename },
      { headers: route.headers, timeout: CHAT_WONDER_VISION_TIMEOUT_MS },
    );
    if (!data?.success) return null;
    const facts =
      data.is_email_screenshot && data.facts && typeof data.facts === "object"
        ? {
            sender: typeof data.facts.sender === "string" ? data.facts.sender : null,
            date: typeof data.facts.date === "string" ? data.facts.date : null,
            amount: typeof data.facts.amount === "string" ? data.facts.amount : null,
            agreement: typeof data.facts.agreement === "string" ? data.facts.agreement : null,
          }
        : null;
    const description = !data.is_email_screenshot && typeof data.description === "string" ? data.description : null;
    outputChars = JSON.stringify(facts ?? description ?? "").length;
    success = true;
    reported = parseReportedUsage(data?.usage);
    return { isEmailScreenshot: Boolean(data.is_email_screenshot), facts, description };
  } catch (err) {
    logger.warn("Chat Wonder evidence-fact extraction failed", { err });
    return null;
  } finally {
    recordChatWonderUsage({
      usage: { ...usage, feature: "evidenceFactsExtract" },
      startedAt,
      inputChars: filename.length,
      outputChars,
      traceStarts: null,
      reported,
      success,
    });
  }
}

export interface NextEvidenceSuggestion {
  gapId: string;
  message: string;
}

/** #159: given a case's open CaseMissingEvidence gaps, asks CW which one is most worth the
 * client's next upload and how to phrase asking for it. Best-effort: null on no gaps, no API key,
 * or any failure — the caller shows nothing in that case, never an error. */
export async function suggestNextEvidence(
  gaps: { id: string; label: string; detail?: string | null }[],
  usage?: Omit<ChatWonderUsageOptions, "feature">,
): Promise<NextEvidenceSuggestion | null> {
  if (!gaps.length) return null;
  const startedAt = Date.now();
  let success = false;
  let reported: ReportedUsage | undefined;
  let outputChars = 0;
  try {
    const route = await documentRouting(usage?.userId);
    const { data } = await axios.post(
      `${CHAT_WONDER_API_URL}/api/legal/suggest-next-evidence`,
      { ...route.fields, gaps: gaps.map((g) => ({ id: g.id, label: maskForAi(g.label, route.fields.jurisdiction ?? null), detail: g.detail ? maskForAi(g.detail, route.fields.jurisdiction ?? null) : null })) },
      { headers: route.headers, timeout: CHAT_WONDER_REST_TIMEOUT_MS },
    );
    if (!data?.success || !data.suggestion) return null;
    const { gapId, message } = data.suggestion;
    if (typeof gapId !== "string" || typeof message !== "string" || !message.trim()) return null;
    outputChars = message.length;
    success = true;
    reported = parseReportedUsage(data?.usage);
    return { gapId, message: message.trim() };
  } catch (err) {
    logger.warn("Chat Wonder suggest-next-evidence failed", { err, gapCount: gaps.length });
    return null;
  } finally {
    recordChatWonderUsage({
      usage: { ...usage, feature: "suggestNextEvidence" },
      startedAt,
      inputChars: gaps.reduce((sum, g) => sum + g.label.length + (g.detail?.length ?? 0), 0),
      outputChars,
      traceStarts: null,
      reported,
      success,
    });
  }
}

export interface RelatedCase {
  type: string;
  title: string | null;
  url: string | null;
  case_number: string | null;
  ra_number: string | null;
  year: unknown;
  snippet: string | null;
  relevance: number | null;
  vetted: boolean;
}

export function stripLegalTag(input: string): string {
  const lower = input.toLowerCase();
  for (const tag of [LEGAL_TAG_KR, LEGAL_TAG_UK, LEGAL_TAG]) {
    if (lower.startsWith(tag)) return input.slice(tag.length).trimStart();
  }
  return input;
}

/** Each tenant's legal persona in Chat Wonder: `legal` (PH, juris.ph), `legal_uk` (UK Legal MCP),
 * `legal_kr` (Korean Law MCP). */
const LEGAL_TAG_BY_TENANT: Record<TenantCode, string> = { PH: LEGAL_TAG, UK: LEGAL_TAG_UK, KR: LEGAL_TAG_KR };

// Picks the tag directly instead of relying on the separate `jurisdiction` payload field —
// the_server.py::process_persona checks this tag first, before its jurisdiction fallback, so
// this alone determines legal vs. legal_uk vs. legal_kr with no dependency on that field being
// read correctly. No tenant (a legacy tenant-less workspace) keeps the PH tag, as before.
export function withLegalTag(input: string, tenantCode?: TenantCode): string {
  const tag = tenantCode ? LEGAL_TAG_BY_TENANT[tenantCode] : LEGAL_TAG;
  return `${tag} ${stripLegalTag(input)}`;
}

/** Thrown by generateTitleViaWs for a genuine transport failure (timeout or socket error),
 * as opposed to resolving "" when Chat Wonder legitimately produced no content — lets the
 * caller log/handle the two cases differently instead of conflating them. */
export class TitleGenerationError extends Error {
  constructor(public readonly reason: "timeout" | "socket_error", message: string) {
    super(message);
    this.name = "TitleGenerationError";
  }
}

export async function generateTitleViaWs(
  prompt: string,
  /** Who the usage row is for; its feature is always "title". */
  usage?: Omit<ChatWonderUsageOptions, "feature">,
): Promise<string> {
  const sessionId = await getChatWonderSessionId();
  const startedAt = Date.now();
  // Chat Wonder's own numbers, from the usage frame it sends just before __END__.
  let reported: ReportedUsage | undefined;
  // Called from the two places this call settles (both behind `settled`), so exactly once.
  const recordUsage = (reply: string, success: boolean) =>
    recordChatWonderUsage({ usage: { ...usage, feature: "title" }, startedAt, inputChars: prompt.length, outputChars: reply.length, traceStarts: null, reported, success });

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(CHAT_WONDER_WS_URL, { headers: routingTenantHeaders(undefined, "lawyers") });
    let accumulated = "";
    let settled = false;

    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch { /* ignore */ }
      recordUsage(value, true);
      resolve(value);
    };

    const fail = (reason: "timeout" | "socket_error", message: string) => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch { /* ignore */ }
      recordUsage("", false);
      reject(new TitleGenerationError(reason, message));
    };

    const timeout = setTimeout(() => fail("timeout", "Chat Wonder title generation timed out after 30s"), 30_000);

    ws.onopen = () => {
      ws.send(JSON.stringify({
        type: "chat",
        // Masked but not counted: the title prompt repeats earlier messages, so counting it would
        // show numbers from past turns under this turn's reply.
        user_input: runInAiMaskScope({ tally: undefined }, () => maskForAi(prompt)),
        session_id: sessionId,
        use_full_legal_chain: false,
      }));
    };

    ws.onmessage = (event) => {
      if (settled) return;
      const msg = typeof event.data === "string" ? event.data : String(event.data);
      // A typed frame is data, never title text: Chat Wonder sends its usage report just before
      // __END__, and appending it would put JSON in the title.
      if (msg.startsWith("{")) {
        try {
          const envelope = JSON.parse(msg);
          if (envelope && typeof envelope.type === "string") {
            if (envelope.type === "usage") reported = parseReportedUsage(envelope.data) ?? reported;
            return;
          }
        } catch {
          // not JSON after all: it is title text
        }
      }
      if (msg === "__END__" || msg.endsWith("__END__")) {
        const content = msg.endsWith("__END__") ? msg.slice(0, -"__END__".length) : "";
        if (content) accumulated += content;
        clearTimeout(timeout);
        finish(accumulated.trim());
        return;
      }
      accumulated += msg;
    };

    ws.onerror = () => { clearTimeout(timeout); fail("socket_error", "Chat Wonder title WS errored"); };
    ws.onclose  = () => { clearTimeout(timeout); finish(accumulated.trim()); };
  });
}

/** How far a streamed turn has got, for progress UI — see streamChatWonderMessage's opts.onStage. */
export type ChatWonderStage = "answering" | "extras";

export interface ChatWonderStreamResult {
  content: string;
  /** Related cases Chat Wonder itself resolved via its own juris.ph MCP tool calls
   * (search_jurisprudence/search_republic_acts/get_case/get_republic_act), already
   * deduped and ranked server-side (vetted get_* entries outranking raw search rows —
   * see chat-wonder-v2-api's legal_citations.py::select_related_cases). Sent as a
   * dedicated [RELATED_CASES] frame; empty for non-legal-persona replies. */
  relatedCases: RelatedCase[];
  /** From Chat Wonder's post-`__END__` `[STRUCTURED_DATA]` frame (legal persona). */
  mindMap?: MindMapItem;
  timeline?: TimelineItem[];
  /** From Chat Wonder's post-`__END__` `[AUDIO_OVERVIEW_DATA]` frame — only present when the
   * turn's user_input matched the_server.py's `_wants_audio_overview` trigger check. */
  audioOverview?: AudioOverviewTurn[];
  /** From Chat Wonder's post-`__END__` `{"type":"reasoning",...}` typed message (legal/legal_uk
   * only) — absent whenever that turn made no tool calls, or generation failed silently on
   * chat-wonder's side. Absence is the normal case for many turns, not an error. */
  reasoning?: ReasoningExplanation;
  /** From Chat Wonder's post-`__END__` `{"type":"decisions",...}` typed message (legal/legal_uk
   * only) — Decision Records (differentiation program, Phase 1), already verified server-side.
   * Absent whenever the turn produced no legal-analysis conclusions worth recording, or
   * generation failed silently. Absence is the normal case for many turns, not an error. */
  decisions?: DecisionRecordsPayload;
  /** From Chat Wonder's post-`__END__` `{"type":"confidence","v":1,...}` typed message (legal,
   * legal_uk and legal_kr; see confidence.py) — Confidence view's per-sentence provenance. Citation
   * `ref`s are still chat-wonder's original hrefs (KR: its `kr:` citation keys) here;
   * persistAssistantTurn remaps them to the Library hrefs rewriteLegalCitationLinks writes. Absent from older chat-wonder builds, when its
   * CONFIDENCE_SPANS flag is off, or for any other persona — the normal case, not an error. */
  confidence?: ConfidencePayload;
  /** From Chat Wonder's pre-`__END__` `[GENERATED_FILE_DATA]` frame (legal persona only) — the
   * raw drafted text from a successful generate_legal_document/draft_pleading tool call, not yet
   * rendered to a file. Rendering happens here, in-process, via GeneratedDocumentExportSvc — see
   * #71. Absent on every turn that didn't draft a document. */
  draftedDocument?: {
    content: string;
    format: "docx" | "pdf";
    documentType?: string;
    documentName?: string;
  };
  /** Persisted counterpart of the live-only `[TRACE]` research/verification steps (see the
   * onmessage handling below) — merged from start/result frame pairs the same way the
   * frontend's extractTraceSteps merges them live, so a later replay matches what was shown
   * while streaming. Empty (not absent) for a turn that made no tool calls. */
  researchSteps: TraceStep[];
  /** Case documents whose FULL text was inlined into this turn's payload (`case_document_texts`).
   * The grounding verifier needs the ground truth of what the model was actually given, not what
   * the case happens to hold: an answer that says a document "is not reproduced in the available
   * extract" is a defect only if the text was there, and a pipeline gap if it wasn't. Empty
   * whenever the whole-case inline was skipped — typically because the bundle exceeded
   * CASE_FULL_TEXT_INLINE_CHARS, which is exactly the case that must not be blamed on the model. */
  inlinedCaseDocumentIds: string[];
}

/** Why a stopped AI job's call ends: the job's own reason (its timeout), or a plain error. */
function jobStopReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("The AI job was stopped");
}

// A REST call to Chat Wonder made inside an AI job's work carries that job's abort signal, so it
// ends when the job passes its time limit (see currentAiJobSignal). A call that sets its own
// signal keeps it.
axios.interceptors.request.use((config) => {
  if (!config.signal && CHAT_WONDER_API_URL && config.url?.startsWith(CHAT_WONDER_API_URL)) {
    const jobSignal = currentAiJobSignal();
    if (jobSignal) config.signal = jobSignal;
  }
  return config;
});

/** Thrown by streamChatWonderMessage when its AbortSignal fires — the user pressed Stop. Not a
 * failure: callers (ChatSvc.processChatGenerationJob) treat it as a normal end of the turn. */
export class GenerationCancelledError extends Error {
  constructor() {
    super("Generation cancelled");
    this.name = "GenerationCancelledError";
  }
}

/**
 * Streams one message to Chat Wonder over the websocket and resolves with its parsed reply. With
 * `opts.trace` the call is also recorded for the AI Reasoning pane (see TraceCollectorSvc);
 * tracing is best-effort and never changes the result or delays it beyond connecting.
 */
export async function streamChatWonderMessage(...args: Parameters<typeof streamChatWonderMessageOnce>): ReturnType<typeof streamChatWonderMessageOnce> {
  // One usage row per call, written however it ends (LlmUsage, epic #399). A retry on a fresh
  // session is a second call to this function and gets its own row.
  const probe: ChatWonderUsageProbe = { inputChars: 0, outputChars: 0, traceStarts: 0 };
  const pin = await resolveLawyerTierPin(args[6]);
  const startedAt = Date.now();
  let success = false;
  try {
    const result = await streamChatWonderMessageTraced(...withUsageProbe(args, probe, pin));
    success = true;
    return result;
  } finally {
    if (!pin) recordChatWonderUsage({
      usage: args[10]?.usage,
      trace: args[10]?.trace,
      startedAt,
      inputChars: probe.inputChars,
      outputChars: probe.outputChars,
      traceStarts: probe.traceStarts,
      reported: probe.reported,
      success,
    });
  }
}

function withUsageProbe(args: Parameters<typeof streamChatWonderMessageOnce>, usageProbe: ChatWonderUsageProbe, pin: Awaited<ReturnType<typeof resolveLawyerTierPin>>) {
  const withProbe = [...args] as typeof args;
  withProbe[10] = { ...args[10], usageProbe, pin };
  return withProbe;
}

async function streamChatWonderMessageTraced(...args: Parameters<typeof streamChatWonderMessageOnce>): ReturnType<typeof streamChatWonderMessageOnce> {
  const sessionId = args[0];
  const opts = args[10];
  const run = opts?.trace;
  if (!run) return streamChatWonderMessageOnce(...args);

  // A pane's run has no UI language of its own: on a KR case its trace follows the case language.
  const analysisLanguage = opts?.analysisLanguage ?? (await traceRunAnalysisLanguage(run, args[6]));
  const collector = await TraceCollectorSvc.startRun(run, sessionId);
  // Set only on a successful attempt, so a failed attempt that is retried does not close the run.
  let reasoning: ReasoningExplanation | undefined;
  try {
    const traced = [...args] as typeof args;
    traced[10] = { ...opts, traceTurnId: run.turnId, ...(analysisLanguage ? { analysisLanguage } : {}) };
    const result = await streamChatWonderMessageOnce(...traced);
    reasoning = result.reasoning;
    return result;
  } finally {
    await collector.stop(reasoning);
  }
}

function streamChatWonderMessageOnce(
  sessionId: string,
  userInput: string,
  onChunk: (text: string) => void,
  documentContext?: string,
  grounding?: CaseDocumentGrounding | string,
  /** Mind Map is case-only (ilovelawyer-app/CONTEXT.md) — MINDMAP_RULE is only appended to
   * user_input when this is set, so chat-wonder is never told the tag format for a general
   * (no-Case) Consultation. */
  caseId?: string,
  // Selects LEGAL_TAG, LEGAL_TAG_UK or LEGAL_TAG_KR in withLegalTag below — not forwarded as a payload
  // field (see that function's comment for why the tag alone is enough).
  tenantCode?: TenantCode,
  /** Aborting closes the Chat Wonder socket and rejects with GenerationCancelledError. Closing
   * the socket is the only stop signal Chat Wonder gets from here. */
  signal?: AbortSignal,
  /** Fired once, when the answer text is complete (Chat Wonder's `__END__` frame) - BEFORE the
   * post-answer extras (timeline, mind map, reasoning, decisions) that can take many more
   * seconds and that this promise still waits for. Lets the UI tell "text done, analysis still
   * finishing" apart from "still writing the answer". Never throws into the stream. */
  onAnswerComplete?: () => void,
  /** Locale the reply must be written in ("en" / "tl" / "ko"), resolved by Jev triage upstream
   * (see resolveReplyLanguage). Omitted, chat-wonder falls back to langid on the query — which
   * reads "uk law" as Indonesian and "CPR 15.4 defence deadline" as French, and then instructs
   * the model to answer in that language. */
  replyLanguage?: string,
  /** `resolveOnAnswerEnd`: settle with the answer text as soon as `__END__` arrives and close the
   * socket, instead of waiting up to STRUCTURED_DATA_WAIT_MS for the post-answer extras
   * (timeline, mind map, reasoning, decisions). For one-shot calls that only want the text —
   * e.g. MindMapSvc.expandNode — where that wait would otherwise dominate the latency. The
   * returned extras are then always empty.
   *
   * `mindMapRequested`: sent as `mind_map_requested`, the only thing that makes chat-wonder build
   * a map (its `[MINDMAP_DATA]` frame). It can't infer that from the text: MINDMAP_RULE, appended
   * to every case turn, itself says "mind map".
   *
   * `mindMapContext`: the case digest (CaseMindMapSvc.buildChatContext) sent as
   * `case_mind_map_context` on a turn that asked for a map, for chat-wonder's map generator to
   * ground the tree in the case rather than the answer text alone. Chat-wonder builds that don't
   * read either field drop unknown fields (ChatRequest.model_fields), so sending them is always safe.
   *
   * `skipLegalVerify`: sent as `skip_legal_verify`, turning off chat-wonder's verify→refine
   * self-check for this turn. For one-shot calls whose reply is structured output rather than an
   * answer (CaseMindMapSvc's document-built map), where a quotation/contradiction audit only adds a
   * rewrite round. */
  opts?: {
    resolveOnAnswerEnd?: boolean;
    /** Separate script generator locale. Earlier Chat Wonder builds ignore unknown fields. */
    audioOverviewLanguage?: AudioOverviewLanguage;
    /** Sent as `analysis_language`: the language chat-wonder writes the decision records and the
     * reasoning explanation in, separately from `reply_language` (which follows the language the
     * message was written in). Omitted, chat-wonder falls back to reply_language. */
    analysisLanguage?: string;
    mindMapRequested?: boolean;
    mindMapContext?: string;
    skipLegalVerify?: boolean;
    /** Sent as `light_extraction` (see LIGHT_EXTRACTION_SOURCES, which sets it for the text-only
     * JSON panes). A Chat Wonder build that doesn't know the field runs the full agent, as before. */
    lightExtraction?: boolean;
    /** Sent as `case_damages`: the case's Damages & Remedies model (DamageClaimSvc.chatContext),
     * which chat-wonder's legal personas inject so answers quote the lawyer's own figures. A
     * chat-wonder build that doesn't know the field drops it. */
    caseDamages?: CaseDamagesChatContext;
    /** Sent as `trace_turn_id`: this turn's id (the user Message that asked), which chat-wonder
     * stamps on every trace event it emits so TraceCollectorSvc can attribute them to the turn and
     * its user. Only real chat turns set it — background generators don't, and a chat-wonder build
     * that doesn't know the field drops it. */
    traceTurnId?: string;
    /** Records this call's reasoning trace for the AI Reasoning pane, under the run's source and
     * turn. Set by the panes' generations (witness scoring, case reconstruction, ...); chat turns
     * are traced by ChatSvc and pass `traceTurnId` instead. Makes the wrapper below start a
     * collector for this session before the payload goes out and stop it when the call ends. */
    trace?: TraceRun;
    /** Fired once per stage as the turn moves through them: "answering" at the first answer
     * chunk (everything before it is Chat Wonder reading the case), then "extras" at `__END__`
     * (the second model call that writes the timeline/mind map/audio overview script). For a
     * progress indicator only — never throws into the stream. */
    onStage?: (stage: ChatWonderStage) => void;
    /** Who the usage row for this call is for (LlmUsage, epic #399). Defaults to `trace`'s source,
     * case and user, then "unknown". */
    usage?: ChatWonderUsageOptions;
    /** Internal: set by streamChatWonderMessage, filled in here as the call runs. */
    usageProbe?: ChatWonderUsageProbe;
    pin?: Awaited<ReturnType<typeof resolveLawyerTierPin>>;
    /** Overrides STRUCTURED_DATA_WAIT_MS for this call's post-`__END__` wait — for a caller
     * whose extra runs reliably longer than the generic budget (AudioOverviewSvc's
     * AUDIO_OVERVIEW_WAIT_MS; see its comment for the measured timings behind that number). */
    structuredDataWaitMs?: number;
    /** Sent as `draft_request`: the "Draft a document" menu's request (DraftingSvc.request). chat-wonder
     * forces its tool on the first model call. A chat-wonder build that doesn't know the field drops it. */
    draftRequest?: DraftRequest;
    /** Sent as `extras`: which post-`__END__` extras this call wants (see paneExtras). Omitted, a
     * traced pane generation (`trace` set) asks for the reasoning only, and any other call for all. */
    extras?: ChatWonderExtra[];
  },
): Promise<ChatWonderStreamResult> {
  userInput = maskForAi(userInput, tenantCode);
  if (signal?.aborted) return Promise.reject(new GenerationCancelledError());
  // Set inside an AI job's work (AiGenerationLockSvc.finishWith): fires when the job passes its
  // time limit, and closes the socket the same way a user's cancel does.
  const jobSignal = currentAiJobSignal();
  if (jobSignal?.aborted) return Promise.reject(jobStopReason(jobSignal));
  return new Promise((resolve, reject) => {
    const streamStartedAt = Date.now();
    logger.info("Chat Wonder: WS connecting", { sessionId, url: CHAT_WONDER_WS_URL });
    const pin = opts?.pin;
    const ws = new WebSocket(CHAT_WONDER_WS_URL, { headers: {
      ...routingTenantHeaders(pin?.tenant ?? tenantCode, "lawyers"), ...(pin && { "x-routing-tier": pin.header }),
    } });
    let tierAcknowledged = false;
    if (pin) ws.once("upgrade", response => { tierAcknowledged = response.headers["x-tier-routing-version"] === "1"; });
    let accumulated = "";
    let sourcesDropped = false;
    let settled = false;
    let relatedCases: RelatedCase[] = [];
    let structuredMindMap: MindMapItem | undefined;
    // From the dedicated [MINDMAP_DATA] frame — wins over the map inside [STRUCTURED_DATA]
    // whichever arrives first, since a build that sends it generates the map on purpose.
    let dedicatedMindMap: MindMapItem | undefined;
    let structuredTimeline: TimelineItem[] | undefined;
    let audioOverviewTurns: AudioOverviewTurn[] | undefined;
    let reasoningExplanation: ReasoningExplanation | undefined;
    let decisionRecords: DecisionRecordsPayload | undefined;
    let confidencePayload: ConfidencePayload | undefined;
    let draftedDocument: ChatWonderStreamResult["draftedDocument"];
    let inlinedCaseDocumentIds: string[] = [];
    const researchSteps = new Map<string, TraceStep>();
    let postEndTimer: ReturnType<typeof setTimeout> | undefined;
    let payloadSentAt: number | undefined;
    let firstChunkAt: number | undefined;
    let endFrameAt: number | undefined;
    const resolved = normalizeGrounding(grounding);
    let reportedStage: ChatWonderStage | undefined;
    const reportStage = (stage: ChatWonderStage) => {
      if (reportedStage === stage) return;
      reportedStage = stage;
      try {
        opts?.onStage?.(stage);
      } catch (err) {
        logger.warn("Chat Wonder: onStage threw, continuing", { sessionId, stage, err });
      }
    };
    // Kicked off alongside the WS connect so the chunk ids are ready (or close to it) by
    // the time onopen fires, instead of waiting on this serially after the socket is up.
    // When chunk ids are already supplied (case-scoped ranking), reuse them; otherwise
    // rank a single document's chunks against userInput — see relevantChunkIdsFor.
    const chunkIdsPromise =
      OMIT_EMBEDDING_RANKING || !resolved
        ? Promise.resolve<string[]>([])
        : resolved.caseDocumentChunkIds !== undefined
          ? Promise.resolve(resolved.caseDocumentChunkIds)
          : resolved.caseDocumentIds.length === 1
            ? relevantChunkIdsFor(resolved.caseDocumentIds[0], userInput)
            : Promise.resolve<string[]>([]);
    const manifestPromise = manifestFor(resolved?.caseDocumentIds ?? [], tenantCode);

    const finish = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      jobSignal?.removeEventListener("abort", onJobAbort);
      if (postEndTimer) clearTimeout(postEndTimer);
      try {
        ws.close();
      } catch {
        // already closing
      }
      logger.info("Chat Wonder: stream finished", {
        sessionId,
        totalMs: Date.now() - streamStartedAt,
        connectToSendMs: payloadSentAt ? payloadSentAt - streamStartedAt : undefined,
        timeToFirstChunkMs: firstChunkAt ? firstChunkAt - streamStartedAt : undefined,
        timeToEndFrameMs: endFrameAt ? endFrameAt - streamStartedAt : undefined,
        structuredDataWaitMs: endFrameAt ? Date.now() - endFrameAt : undefined,
        contentChars: accumulated.length,
      });
      if (opts?.usageProbe) opts.usageProbe.outputChars = accumulated.length;
      resolve({
        content: accumulated,
        relatedCases,
        mindMap: dedicatedMindMap ?? structuredMindMap,
        timeline: structuredTimeline,
        audioOverview: audioOverviewTurns,
        reasoning: reasoningExplanation,
        decisions: decisionRecords,
        confidence: confidencePayload,
        draftedDocument,
        researchSteps: Array.from(researchSteps.values()),
        inlinedCaseDocumentIds,
      });
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      jobSignal?.removeEventListener("abort", onJobAbort);
      if (postEndTimer) clearTimeout(postEndTimer);
      try {
        ws.close();
      } catch {
        // already closing
      }
      const streamLog = {
        sessionId,
        totalMs: Date.now() - streamStartedAt,
        connectToSendMs: payloadSentAt ? payloadSentAt - streamStartedAt : undefined,
        timeToFirstChunkMs: firstChunkAt ? firstChunkAt - streamStartedAt : undefined,
      };
      if (err instanceof GenerationCancelledError) logger.info("Chat Wonder: stream cancelled by user", streamLog);
      else logger.error("Chat Wonder: stream failed", { ...streamLog, err });
      reject(err);
    };

    const onAbort = () => fail(new GenerationCancelledError());
    signal?.addEventListener("abort", onAbort, { once: true });
    const onJobAbort = () => fail(jobStopReason(jobSignal!));
    jobSignal?.addEventListener("abort", onJobAbort, { once: true });

    const armPostEndWait = () => {
      if (postEndTimer) return;
      endFrameAt = Date.now();
      reportStage("extras");
      try {
        onAnswerComplete?.();
      } catch (err) {
        logger.warn("Chat Wonder: onAnswerComplete threw, continuing", { sessionId, err });
      }
      if (opts?.resolveOnAnswerEnd) {
        finish();
        return;
      }
      const waitBudgetMs = opts?.structuredDataWaitMs ?? STRUCTURED_DATA_WAIT_MS;
      logger.info("Chat Wonder: __END__ frame received, waiting for structured data", {
        sessionId,
        timeToEndFrameMs: endFrameAt - streamStartedAt,
        structuredDataWaitBudgetMs: waitBudgetMs,
      });
      postEndTimer = setTimeout(() => finish(), waitBudgetMs);
    };

    ws.onopen = () => {
      if (pin && !tierAcknowledged) return fail(new Error("Chat Wonder could not confirm the selected tier route"));
      Promise.all([chunkIdsPromise, manifestPromise])
        .then(async ([chunkIds, manifest]) => {
          // Before the payload goes out: Chat Wonder may call back for these ids at once.
          await registerTurnDocuments(resolved?.caseDocumentIds ?? []);
          const fullTexts = resolved && resolved.inlineFullText !== false ? await fullTextsFor(resolved.caseDocumentIds, manifest) : [];
          inlinedCaseDocumentIds = fullTexts.map((t) => t.id);
          const payload: {
            type: string;
            user_input: string;
            case_id?: string;
            session_id: string;
            use_full_legal_chain: boolean;
            document_context?: string;
            case_document_ids?: string[];
            case_document_chunk_ids?: string[];
            case_document_manifest?: { id: string; name: string; category: string | null }[];
            case_document_texts?: { id: string; name: string; text: string }[];
            reply_language?: string;
            analysis_language?: string;
            audio_overview_language?: AudioOverviewLanguage;
            jurisdiction?: TenantCode;
            mind_map_requested?: boolean;
            case_mind_map_context?: string;
            skip_legal_verify?: boolean;
            light_extraction?: boolean;
            draft_request?: Pick<DraftRequest, "tool" | "document_type" | "pleading_type">;
            case_damages?: unknown;
            trace_turn_id?: string;
            extras?: ChatWonderExtra[];
            prompt_cache_key?: string;
          } = {
            type: "chat",
            user_input: withLegalTag(userInput, tenantCode) + (caseId ? MINDMAP_RULE : ""),
            session_id: sessionId,
            use_full_legal_chain: false,
            ...(caseId && { case_id: caseId }),
          };
          if (documentContext) {
            payload.document_context = maskForAi(documentContext, tenantCode);
          }
          if (replyLanguage) {
            payload.reply_language = replyLanguage;
          }
          if (opts?.analysisLanguage) {
            payload.analysis_language = opts.analysisLanguage;
          }
          if (opts?.audioOverviewLanguage) {
            payload.audio_overview_language = opts.audioOverviewLanguage;
          }
          // chat-wonder-v2-api#145 (CW-6): the only thing that tells chat-wonder which tenant's
          // allowed-language set to clamp the reply to — mirrors callChatWonderRest's existing
          // `payload.jurisdiction = tenantCode` below, which withLegalTag's own comment already
          // calls "chat-wonder-v2-api's own contract" for this wire field name.
          if (tenantCode) {
            payload.jurisdiction = tenantCode;
          }
          if (opts?.mindMapRequested) {
            payload.mind_map_requested = true;
          }
          if (opts?.skipLegalVerify) {
            payload.skip_legal_verify = true;
          }
          const promptCacheKey = promptCacheKeyFor(caseId ?? opts?.trace?.caseId);
          if (promptCacheKey) {
            payload.prompt_cache_key = promptCacheKey;
          }
          const extras = paneExtras(opts);
          if (extras) {
            payload.extras = extras;
          }
          if (opts?.draftRequest) {
            // Only which tool to force: chat-wonder reads nothing else, and the form's values are
            // already in user_input, where they are masked like the rest of the message. Sending
            // them here as well would carry them past that masking.
            const { tool, document_type, pleading_type } = opts.draftRequest;
            payload.draft_request = { tool, ...(document_type && { document_type }), ...(pleading_type && { pleading_type }) };
          }
          if (opts?.caseDamages) {
            const damages = opts.caseDamages;
            payload.case_damages = tenantCode === "KR" ? {
              ...damages,
              pendingEvidence: damages.pendingEvidence.map(text => maskForAi(text, tenantCode)),
              heads: damages.heads.map(head => ({ ...head, category: maskForAi(head.category, tenantCode),
                label: maskForAi(head.label, tenantCode), basis: head.basis && maskForAi(head.basis, tenantCode),
                pendingEvidence: head.pendingEvidence && maskForAi(head.pendingEvidence, tenantCode) })),
            } : damages;
          }
          if (opts?.traceTurnId) {
            payload.trace_turn_id = opts.traceTurnId;
          }
          if (wantsLightExtraction(opts, resolved?.caseDocumentIds)) {
            payload.light_extraction = true;
          }
          if (opts?.mindMapContext) {
            payload.case_mind_map_context = maskForAi(opts.mindMapContext, tenantCode);
          }
          // Always send case_document_ids (including []) so chat-wonder replaces
          // session-scoped active_case_documents instead of keeping prior-case docs.
          // chat-wonder ChatRequest only reads the plural field — singular is ignored.
          payload.case_document_ids = resolved?.caseDocumentIds ?? [];
          if (resolved) {
            if (chunkIds.length) payload.case_document_chunk_ids = chunkIds;
            payload.case_document_manifest = manifest;
            if (fullTexts.length) payload.case_document_texts = fullTexts.map(doc => ({ ...doc, name: maskForAi(doc.name, tenantCode), text: maskForAi(doc.text, tenantCode) }));
          }
          // What this call sent the model, for its usage row (LlmUsage): the text fields, not the ids.
          if (opts?.usageProbe) {
            opts.usageProbe.inputChars =
              payload.user_input.length +
              (payload.document_context?.length ?? 0) +
              (payload.case_mind_map_context?.length ?? 0) +
              (payload.case_document_manifest ? JSON.stringify(payload.case_document_manifest).length : 0) +
              (payload.case_document_texts?.reduce((n, d) => n + d.text.length, 0) ?? 0) +
              (payload.case_damages ? JSON.stringify(payload.case_damages).length : 0);
          }
          // document_context / case_document_texts can be the full text of the whole case —
          // logged as lengths, not inline, so one chatty turn doesn't blow up combined.log.
          payloadSentAt = Date.now();
          logger.info("Chat Wonder WS payload", {
            url: CHAT_WONDER_WS_URL,
            sessionId, jurisdiction: tenantCode, model: pin?.model, inputChars: payload.user_input.length,
            documentCount: payload.case_document_ids?.length, contextChars: payload.document_context?.length,
            connectToSendMs: payloadSentAt - streamStartedAt,
          });
          ws.send(JSON.stringify(payload));
        })
        .catch((err) => fail(err instanceof Error ? err : new Error(String(err))));
    };

    ws.onmessage = (event) => {
      if (settled) return;

      let message = typeof event.data === "string" ? event.data : String(event.data);

      // The typed-envelope frames on this socket — the whole message is valid JSON on its
      // own (see chat-wonder-v2-api's the_server.py, the "reasoning"/"decisions" send_text
      // calls), unlike every other frame here which is a `[TAG]`-prefixed string. Must be
      // checked before any of the string-based branches below, since JSON.parse would throw
      // (and is caught) for all of those.
      let typedEnvelope: any = null;
      try {
        typedEnvelope = JSON.parse(message);
      } catch {
        typedEnvelope = null;
      }
      if (typedEnvelope && typedEnvelope.type === "reasoning") {
        const parsed = parseReasoningPayload(typedEnvelope.data);
        if (parsed) reasoningExplanation = parsed;
        return;
      }
      if (typedEnvelope && typedEnvelope.type === "decisions") {
        const parsed = parseDecisionsPayload(typedEnvelope.data);
        if (parsed) decisionRecords = parsed;
        return;
      }
      if (typedEnvelope && typedEnvelope.type === "usage") {
        logger.info("Chat Wonder usage", typedEnvelope.data);
        const reported = parseReportedUsage(typedEnvelope.data);
        if (reported && opts?.usageProbe) opts.usageProbe.reported = reported;
        return;
      }
      // Confidence view (chat-wonder's confidence.py), sent right after __END__. Flat payload —
      // the whole envelope goes to the parser, not a `.data` field.
      if (typedEnvelope && typedEnvelope.type === "confidence") {
        const parsed = parseConfidencePayload(typedEnvelope);
        if (parsed) confidencePayload = parsed;
        return;
      }
      // Any OTHER typed envelope this build doesn't know. Without this it fell through to the
      // text branches below and — on a turn with no [Sources] frame to set sourcesDropped — was
      // appended to `accumulated`: raw JSON streamed to the user and saved into their history.
      // That's what chat-wonder's confidence envelope would have done before the branch above
      // existed, and what the next new envelope type would do. Log it and drop it.
      if (typedEnvelope && typeof typedEnvelope === "object" && !Array.isArray(typedEnvelope) && typeof typedEnvelope.type === "string") {
        logger.info("Chat Wonder: ignoring unrecognized typed envelope", { sessionId, type: typedEnvelope.type });
        return;
      }

      // Legal persona: `__END__` unlocks the text stream, then a second LLM call
      // emits `[STRUCTURED_DATA]` (timeline + mind map) and `[DONE]` (the_server.py).
      // Closing on `__END__` used to drop the map even though /message already had text.
      if (message === "[DONE]" || message.trim() === "[DONE]") {
        finish();
        return;
      }

      const structuredIdx = message.indexOf("[STRUCTURED_DATA]");
      if (structuredIdx !== -1) {
        let payload = message.slice(structuredIdx + "[STRUCTURED_DATA]".length);
        const doneIdx = payload.indexOf("[DONE]");
        if (doneIdx !== -1) payload = payload.slice(0, doneIdx);
        const parsed = parseStructuredDataPayload(payload);
        if (parsed.mindMap) structuredMindMap = parsed.mindMap;
        if (parsed.timeline) structuredTimeline = parsed.timeline;
        if (doneIdx !== -1) finish();
        return;
      }

      // Only on turns that asked for a map, from a chat-wonder build with a dedicated map
      // generator — older builds keep sending the map inside [STRUCTURED_DATA] above, and both
      // are read, so either build works against this API.
      const mindMapIdx = message.indexOf("[MINDMAP_DATA]");
      if (mindMapIdx !== -1) {
        let payload = message.slice(mindMapIdx + "[MINDMAP_DATA]".length);
        const doneIdx = payload.indexOf("[DONE]");
        if (doneIdx !== -1) payload = payload.slice(0, doneIdx);
        const parsed = parseMindMapDataPayload(payload);
        if (parsed) dedicatedMindMap = parsed;
        else logger.warn("Chat Wonder: unreadable [MINDMAP_DATA] frame", { sessionId, chars: payload.length });
        if (doneIdx !== -1) finish();
        return;
      }

      // Only ever sent when this turn's input matched the_server.py's audio-overview
      // trigger check — absent on every other legal turn, unlike STRUCTURED_DATA above.
      const audioOverviewIdx = message.indexOf("[AUDIO_OVERVIEW_DATA]");
      if (audioOverviewIdx !== -1) {
        let payload = message.slice(audioOverviewIdx + "[AUDIO_OVERVIEW_DATA]".length);
        const doneIdx = payload.indexOf("[DONE]");
        if (doneIdx !== -1) payload = payload.slice(0, doneIdx);
        audioOverviewTurns = parseAudioOverviewPayload(payload);
        if (doneIdx !== -1) finish();
        return;
      }

      // Legal persona only, sent as its own frame before __END__ (see the_server.py's
      // /chat-stream handler, alongside [TAILOR_DATA]/[MAPS_DATA] for other personas) —
      // never mixed into the answer text, so no [DONE]-stripping needed here.
      const generatedFileIdx = message.indexOf("[GENERATED_FILE_DATA]");
      if (generatedFileIdx !== -1) {
        const payload = message.slice(generatedFileIdx + "[GENERATED_FILE_DATA]".length);
        try {
          const parsed = JSON.parse(payload);
          if (parsed && typeof parsed.content === "string") {
            draftedDocument = {
              content: parsed.content,
              format: parsed.format === "pdf" ? "pdf" : "docx",
              documentType: parsed.document_type,
              documentName: parsed.document_name,
            };
          }
        } catch {
          // malformed frame — leave draftedDocument unset
        }
        return;
      }

      if (message === "__END__") {
        armPostEndWait();
        return;
      }

      // Chat Wonder sends these as plain streamed text, not a distinct protocol frame —
      // without this check they'd be silently appended to the answer and shown to the
      // user as if the AI had said "[Error] Unknown session." Must reject, not resolve,
      // so callers can detect this and retry with a fresh session_id instead of
      // displaying it as a real response.
      //
      // But only while nothing has arrived. the_server.py's chat_stream wraps the whole
      // turn — including the post-__END__ timeline/mind-map/reasoning generation — in one
      // try, and sends "[Error] ..." for any exception in it. Rejecting at that point threw
      // away a reply the user had already watched stream in: ChatSvc.processChatGenerationJob
      // never reached ChatSvc.persistAssistantTurn, so the turn vanished from history on the
      // next page load. Once there is content, treat the frame as a warning and resolve with
      // what we have — the answer is real even if the extras behind it failed.
      if (message.startsWith("[Error]")) {
        const detail = message.replace(/^\[Error\]\s*/, "");
        if (accumulated.trim().length === 0) {
          fail(new Error(detail));
        } else {
          logger.warn("Chat Wonder sent [Error] after reply content; keeping the reply", {
            sessionId,
            contentLength: accumulated.length,
          });
          finish();
        }
        return;
      }

      // Glass-box research-trace frames (see the_server.py's/legal_responses_chain.py's
      // '[TRACE]' yields, sent as their own standalone WS message each, never mixed with prose).
      // Forwarded via onChunk so the app's live trace UI can render them as they arrive, and
      // still deliberately excluded from `accumulated` — they aren't part of the AI's answer and
      // must never survive into the persisted transcript (unlike [MINDMAP]/[TIMELINE], which the
      // frontend strips only for the *live* bubble because the backend's own response-parser
      // still needs to see them once to extract structured data before persisting the rest).
      // They ARE captured separately below into `researchSteps`, merging each tool call's
      // 'start'/'result' frame pair by id — this is the persisted counterpart of the live-only
      // trace UI (see ChatWonderStreamResult.researchSteps).
      if (message.startsWith("[TRACE]")) {
        onChunk(message);
        const frame = parseTraceFrame(message);
        if (frame) {
          const existing = researchSteps.get(frame.id);
          if (frame.phase === "start") {
            if (!existing && opts?.usageProbe) opts.usageProbe.traceStarts += 1;
            researchSteps.set(frame.id, {
              id: frame.id,
              tool: frame.tool ?? existing?.tool ?? "",
              label: frame.label ?? existing?.label ?? "",
              count: existing?.count,
              status: "active",
            });
          } else if (frame.phase === "result" && existing) {
            researchSteps.set(frame.id, { ...existing, count: frame.count, status: "done" });
          }
        }
        return;
      }

      // Note whether this frame carries the terminator so it can still get its
      // [RELATED_CASES]/[Sources] stripped below instead of being flushed raw —
      // Chat Wonder often ships the tag and __END__ together in the final frame.
      const isFinal = message.endsWith("__END__");
      if (isFinal) message = message.slice(0, -"__END__".length);

      // Chat Wonder's own MCP-grounded related cases, sent as a dedicated frame right
      // before __END__ (see the_server.py's /chat-stream handler). Must be captured
      // before the sourcesDropped blanking below, which would otherwise silently
      // swallow it since this frame always arrives right after [Sources].
      const relatedIdx = message.indexOf("[RELATED_CASES]");
      if (relatedIdx !== -1) {
        try {
          relatedCases = JSON.parse(message.slice(relatedIdx + "[RELATED_CASES]".length));
        } catch {
          // malformed frame — leave relatedCases as whatever it was (usually [])
        }
        message = message.slice(0, relatedIdx);
      }

      if (sourcesDropped) {
        message = "";
      } else {
        const idx = message.indexOf("[Sources]");
        if (idx !== -1) {
          sourcesDropped = true;
          message = message.slice(0, idx);
        }
      }

      if (message) {
        if (!firstChunkAt) {
          firstChunkAt = Date.now();
          logger.info("Chat Wonder: first content chunk received", {
            sessionId,
            timeToFirstChunkMs: firstChunkAt - streamStartedAt,
          });
          reportStage("answering");
        }
        accumulated += message;
        onChunk(message);
      }

      if (isFinal) armPostEndWait();
    };

    ws.onerror = () => {
      if (settled) return;
      // Same reasoning as the [Error]-frame handler above: a socket-level error after the
      // reply has already streamed to and rendered in the client must not throw that reply
      // away — the user watched it arrive, and rejecting here means
      // ChatSvc.processChatGenerationJob never reaches ChatSvc.persistAssistantTurn, so the
      // turn vanishes from history for good.
      if (accumulated.trim().length === 0) {
        settled = true;
        if (postEndTimer) clearTimeout(postEndTimer);
        reject(new HttpError("Chat Wonder connection error", 503));
      } else {
        logger.warn("Chat Wonder socket error after reply content; keeping the reply", {
          sessionId,
          contentLength: accumulated.length,
        });
        finish();
      }
    };

    ws.onclose = () => {
      if (settled) return;
      // A close AFTER __END__ is the normal end of a turn (or the structured-data wait being cut
      // short) — finish with what we have. A close BEFORE __END__ with nothing streamed is chat-
      // wonder dying mid-turn (container restart, keepalive ping timeout, proxy drop): it must
      // surface as a failure so the worker records FAILED + chat:error instead of persisting an
      // empty assistant message as DONE, which is what happened on every such close before this.
      // A close before __END__ with content already streamed keeps the reply, same as onerror.
      if (endFrameAt || accumulated.trim().length > 0) {
        if (!endFrameAt) {
          logger.warn("Chat Wonder closed before __END__ but after reply content; keeping the reply", {
            sessionId,
            contentLength: accumulated.length,
          });
        }
        finish();
        return;
      }
      settled = true;
      if (postEndTimer) clearTimeout(postEndTimer);
      logger.error("Chat Wonder closed the stream before __END__ with no content", {
        sessionId,
        totalMs: Date.now() - streamStartedAt,
        payloadSent: Boolean(payloadSentAt),
      });
      reject(new HttpError("Chat Wonder closed the stream before completing the reply", 503));
    };
  });
}

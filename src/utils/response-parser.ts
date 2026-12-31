// Ported from law-ph's lib/citation-parser.ts — extracts the [TIMELINE] / [MINDMAP]
// structured-data blocks Chat Wonder embeds in AI response text, and strips them
// from the text before it's persisted/displayed as a chat message.

import { MIND_MAP_LIMITS, MIND_MAP_FIXED_BRANCH_IDS } from "../constants/mind-map-limits.constants";
import logger from "./logger";

export interface TimelineItem {
  title: string;
  date?: string;
  description: string;
  status: "completed" | "pending" | "active";
}

export interface MindMapItem {
  /** Path-based and stable across regenerations — see normalizeMindMap. */
  id: string;
  label: string;
  description?: string;
  isRoot?: boolean;
  /** Levels below the root; the root is 0. Absent on maps saved before normalizeMindMap set it. */
  depth?: number;
  /** This node has (or could have) more below it than the tree carries — either the model said
   * so or normalizeMindMap trimmed children to stay inside MIND_MAP_LIMITS. */
  hasMore?: boolean;
  /** The model's own id for this node, kept only when it differs from the path id. */
  sourceId?: string;
  media?: unknown[];
  /** Case documents this point comes from — set on document-built case maps (CaseMindMapSvc),
   * which drops any id that isn't one of the case's documents before saving. */
  sources?: MindMapSource[];
  /** What Jev found when it checked this node against the case data and any passage it cites
   * (mind-map-jev.ts).
   * Absent until checked, and cleared when the node's text is edited. */
  check?: MindMapNodeCheck;
  /** Set when a document this point cited was removed or archived and the map wasn't rebuilt
   * (someone had expanded it) — the citation is gone, the point stays for the lawyer to judge. */
  sourceRemoved?: boolean;
  children: MindMapItem[];
}

export interface MindMapSource {
  documentId: string;
  page?: number;
}

export const MIND_MAP_CHECK_VERDICTS = ["SUPPORTED", "UNSUPPORTED", "CONTRADICTED"] as const;

export interface MindMapNodeCheck {
  verdict: (typeof MIND_MAP_CHECK_VERDICTS)[number];
  confidence: number;
  /** What Jev judged against: the case data alone ("caseData"), or the case data plus the page the
   * point cites ("document"). Checks saved before case-data judging have no basis: "document". */
  basis: "caseData" | "document";
  /** assertion-check.ts's EVIDENCE_KINDS — what the cited passage amounts to. Only on checks
   * saved before case-data judging (mind-map-jev.ts no longer asks it). */
  evidenceKind?: string;
  /** The cited document the verdict was reached on ("document" basis only). */
  documentId?: string;
  page?: number;
  /** False when the cited passage was the document's most relevant chunks because no page was
   * cited or that page had no text — weaker evidence. "document" basis only. */
  located?: boolean;
  checkedAt: string;
}

export interface AudioOverviewTurn {
  speaker: "HOST_A" | "HOST_B";
  text: string;
}

export interface CitationReason {
  title: string;
  why_cited: string;
}

export interface ReasoningExplanation {
  reasoning: string;
  citation_reasons: CitationReason[];
}

// One row of the live "glass-box" research trace (ResearchTraceList on the frontend) — a tool
// call's 'start' frame (id/tool/label) and its 'result' frame (id/count) share one id and are
// merged into a single step, the same way the frontend's own extractTraceSteps does
// (ilovelawyer-app/lib/chat/mind-map-parser.ts), so a persisted step matches what was shown live.
export interface TraceStep {
  id: string;
  tool: string;
  label: string;
  count?: number;
  status: "active" | "done";
}

export interface TopicSection {
  title: string;
  content: string;
}

/**
 * Extracts a timeline from AI responses.
 * Supports: [TIMELINE]...[/TIMELINE] JSON wrapper, an unclosed tag (streaming cutoff),
 * and a bare JSON array fallback.
 */
export function extractTimeline(text: string): TimelineItem[] | undefined {
  const timelineRegex = /\[TIMELINE\]([\s\S]*?)\[\/TIMELINE\]/i;
  const match = text.match(timelineRegex);

  let jsonStr = "";
  if (match) {
    jsonStr = match[1].trim();
  } else {
    const openTagRegex = /\[TIMELINE\]([\s\S]*?)(?:\[MINDMAP\]|\[ILM_META\]|$)/i;
    const openMatch = text.match(openTagRegex);
    if (openMatch) {
      jsonStr = openMatch[1].trim();
    } else {
      const fallbackMatch = text.match(/(\[\s*\{\s*"title"\s*:[\s\S]*?\}\s*\])/i);
      if (fallbackMatch) jsonStr = fallbackMatch[1].trim();
    }
  }

  if (!jsonStr) return undefined;

  const parsed = safeJsonParse(jsonStr.replace(/^﻿/, ""));
  if (Array.isArray(parsed) && parsed.length > 0) {
    return parsed as TimelineItem[];
  }

  return undefined;
}

function isMindMapShape(v: unknown): v is MindMapItem {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const anyV: any = v;
  return Boolean(anyV.id || anyV.nodes || anyV.label || anyV.children);
}

// Same child-key aliases the app's renderer accepts (components/chat/mind-map/index.tsx).
function mindMapChildren(item: any): any[] {
  const kids = item.children ?? item.items ?? item.nodes ?? item.subnodes ?? item.branches ?? item.subitems;
  return Array.isArray(kids) ? kids.filter((k) => k && typeof k === "object" && !Array.isArray(k)) : [];
}

function firstText(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

function fixedBranchId(item: any): string | undefined {
  for (const raw of [item.id, item.label]) {
    if (typeof raw !== "string") continue;
    const key = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (MIND_MAP_FIXED_BRANCH_IDS[key]) return MIND_MAP_FIXED_BRANCH_IDS[key];
  }
  return undefined;
}

function mindMapSources(raw: unknown): MindMapSource[] {
  if (!Array.isArray(raw)) return [];
  const out: MindMapSource[] = [];
  for (const item of raw) {
    // Models drift on the shape: a bare "D3", or the id under another key. What it refers to is
    // settled later against the case's documents (resolveCaseSources / keepOnlyCaseSources).
    const ref = typeof item === "string" ? item : (item?.documentId ?? item?.id ?? item?.doc ?? item?.document);
    const documentId = typeof ref === "string" ? ref.trim() : "";
    if (!documentId) continue;
    const page = Number(typeof item === "object" ? item?.page : undefined);
    out.push(Number.isInteger(page) && page > 0 ? { documentId, page } : { documentId });
  }
  return out;
}

function mindMapCheck(raw: any): MindMapNodeCheck | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  if (!(MIND_MAP_CHECK_VERDICTS as readonly string[]).includes(raw.verdict)) return undefined;
  const hasDocument = typeof raw.documentId === "string" && raw.documentId !== "";
  // A "document" check without its document says nothing checkable — drop it. Older checks have
  // no basis and always named a document.
  const basis: MindMapNodeCheck["basis"] = raw.basis === "caseData" ? "caseData" : "document";
  if (basis === "document" && !hasDocument) return undefined;
  const confidence = Number(raw.confidence);
  const check: MindMapNodeCheck = {
    verdict: raw.verdict,
    confidence: Number.isFinite(confidence) ? confidence : 0,
    basis,
    checkedAt: typeof raw.checkedAt === "string" ? raw.checkedAt : "",
  };
  if (hasDocument) {
    check.documentId = raw.documentId;
    check.located = raw.located === true;
    const page = Number(raw.page);
    if (Number.isInteger(page) && page > 0) check.page = page;
  }
  if (typeof raw.evidenceKind === "string" && raw.evidenceKind) check.evidenceKind = raw.evidenceKind;
  return check;
}

function subtreeSize(src: any): number {
  return 1 + mindMapChildren(src).reduce((n, kid) => n + subtreeSize(kid), 0);
}

function toMindMapNode(src: any, id: string, depth: number): MindMapItem {
  const node: MindMapItem = { id, label: firstText(src.label, src.text, src.title) ?? "Untitled", children: [] };
  const description = firstText(src.description, src.details, src.summary);
  if (description) node.description = description;
  if (depth === 0) node.isRoot = true;
  node.depth = depth;
  if (src.hasMore === true) node.hasMore = true;
  // An already-normalized tree carries sourceId and a path id — keep the original model id
  // rather than recording the path id as the "source", so normalizing twice changes nothing.
  const sourceId = firstText(src.sourceId, src.id);
  if (sourceId && sourceId !== id) node.sourceId = sourceId;
  if (Array.isArray(src.media)) node.media = src.media;
  const sources = mindMapSources(src.sources);
  if (sources.length) node.sources = sources;
  const check = mindMapCheck(src.check);
  if (check) node.check = check;
  if (src.sourceRemoved === true) node.sourceRemoved = true;
  return node;
}

/** A child's number under its parent when its id is already `<prefix><n>` (a path id from an
 * earlier normalize), else null. */
function keptNumber(id: unknown, prefix: string): number | null {
  if (typeof id !== "string" || !id.startsWith(prefix)) return null;
  const rest = id.slice(prefix.length);
  return /^[1-9]\d*$/.test(rest) ? Number(rest) : null;
}

/**
 * Ids for one sibling group. A child that already carries a valid, unclaimed path id keeps it —
 * so deleting a node (MindMapSvc.editNode) doesn't renumber the siblings after it, which would
 * move collapse state and in-flight expands onto the wrong node. When nothing in the group has
 * one yet (a fresh model tree), ids follow position; otherwise new children take the next number
 * after the highest one kept.
 */
function childIds(parentId: string, kids: any[], depth: number): string[] {
  if (depth === 0) {
    const used = new Set<string>();
    const kept = kids.map((kid) => {
      const fixed = fixedBranchId(kid);
      const id = fixed ?? (keptNumber(kid.id, "b") !== null ? kid.id : null);
      if (!id || used.has(id)) return null;
      used.add(id);
      return id as string;
    });
    let next = Math.max(0, ...[...used].map((id) => keptNumber(id, "b") ?? 0)) + 1;
    return kept.map((id, i) => {
      if (id) return id;
      const positional = `b${i + 1}`;
      if (!used.has(positional)) {
        used.add(positional);
        return positional;
      }
      while (used.has(`b${next}`)) next++;
      used.add(`b${next}`);
      return `b${next}`;
    });
  }
  const prefix = `${parentId}.`;
  const used = new Set<number>();
  const kept = kids.map((kid) => {
    const n = keptNumber(kid.id, prefix);
    if (n === null || used.has(n)) return null;
    used.add(n);
    return n;
  });
  if (used.size === 0) return kids.map((_, i) => `${prefix}${i + 1}`);
  let next = Math.max(...used) + 1;
  return kept.map((n) => `${prefix}${n ?? next++}`);
}

/**
 * Rebuilds the tree with stable, path-based ids and enforces MIND_MAP_LIMITS.
 *
 * Model-chosen ids change on every generation, which reset collapse state and would leave
 * nothing for a per-node action to point at. Instead: `root`; the five fixed first-level
 * branches by name (`legalBasis`, `keyFacts`, …), any other first-level node `b<n>`; everything
 * deeper `<parent id>.<n>` (`legalBasis.1.2`) — see childIds for how existing ids survive edits.
 * Walks breadth-first, so when the tree is over the node cap it's the deepest/last nodes that go
 * and every kept level stays complete; a node that lost children is marked `hasMore`.
 */
function canonicalizeMindMap(tree: any): { root: MindMapItem; trimmed: number } {
  const { maxDepth, maxNodes } = MIND_MAP_LIMITS;
  const root = toMindMapNode(tree, "root", 0);
  const queue: { src: any; node: MindMapItem }[] = [{ src: tree, node: root }];
  let count = 1;
  let trimmed = 0;

  for (let q = 0; q < queue.length; q++) {
    const { src, node } = queue[q];
    const kids = mindMapChildren(src);
    const depth = node.depth ?? 0;
    if (depth >= maxDepth) {
      if (kids.length) {
        node.hasMore = true;
        trimmed += kids.reduce((n, kid) => n + subtreeSize(kid), 0);
      }
      continue;
    }
    const ids = childIds(node.id, kids, depth);
    for (let i = 0; i < kids.length; i++) {
      if (count >= maxNodes) {
        node.hasMore = true;
        trimmed += kids.slice(i).reduce((n, kid) => n + subtreeSize(kid), 0);
        break;
      }
      const child = toMindMapNode(kids[i], ids[i], depth + 1);
      node.children.push(child);
      queue.push({ src: kids[i], node: child });
      count++;
    }
  }
  return { root, trimmed };
}

/** Unwraps Chat Wonder / LLM wrappers (`mindMap`, `root`) down to a renderable tree, then
 * gives it stable ids and keeps it inside MIND_MAP_LIMITS (see canonicalizeMindMap). */
export function normalizeMindMap(v: unknown): MindMapItem | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const anyV: any = v;
  const nested = anyV.mindMap ?? anyV.mindmap ?? anyV.mind_map;
  const tree =
    nested && typeof nested === "object" && !Array.isArray(nested)
      ? nested
      : anyV.root && typeof anyV.root === "object" && !Array.isArray(anyV.root) &&
          (anyV.root.label || anyV.root.id || anyV.root.children)
        ? anyV.root
        : anyV;
  if (!isMindMapShape(tree)) return undefined;
  const { root, trimmed } = canonicalizeMindMap(tree);
  if (trimmed > 0) {
    logger.warn("Mind map trimmed to MIND_MAP_LIMITS", { trimmedNodes: trimmed, ...MIND_MAP_LIMITS });
  }
  return root;
}

/**
 * Chat Wonder legal persona emits `[STRUCTURED_DATA]{"timeline":[...],"mindMap":{...}}`
 * after `__END__` (see chat-wonder-v2-api `_generate_structured_data`). Not the older
 * `[MINDMAP]...[/MINDMAP]` inline tags.
 */
export function parseStructuredDataPayload(raw: string): {
  timeline?: TimelineItem[];
  mindMap?: MindMapItem;
} {
  const parsed = safeJsonParse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

  const anyV = parsed as any;
  const timeline =
    Array.isArray(anyV.timeline) && anyV.timeline.length > 0
      ? (anyV.timeline as TimelineItem[])
      : undefined;

  const nested = anyV.mindMap ?? anyV.mindmap ?? anyV.mind_map;
  const mindMap = nested ? normalizeMindMap(nested) : normalizeMindMap(parsed);
  return { timeline, mindMap };
}

/**
 * Chat Wonder's dedicated `[MINDMAP_DATA]{...tree...}` frame — the map in a frame of its own,
 * sent after `__END__` only on turns that asked for a map (chat-wonder's `_generate_mind_map`,
 * replacing the map inside `[STRUCTURED_DATA]`). A bare tree or a `{"mindMap": {...}}` wrapper
 * both work; normalized like every other map (path ids, MIND_MAP_LIMITS).
 */
export function parseMindMapDataPayload(raw: string): MindMapItem | undefined {
  return normalizeMindMap(safeJsonParse(raw));
}

/**
 * Chat Wonder's dedicated `[AUDIO_OVERVIEW_DATA]{"turns":[...]}` frame (the_server.py's
 * `_generate_audio_overview_script`, gated by `_wants_audio_overview` — only sent when the
 * hidden Audio Overview trigger message asked for it, unlike STRUCTURED_DATA which is
 * unconditional). Always its own clean frame, never inline-embedded in the streamed answer
 * text the way [MINDMAP]/[TIMELINE] are, so — unlike extractMindMap below — this doesn't need
 * to tolerate a streaming-cutoff partial tag.
 */
export function parseAudioOverviewPayload(raw: string): AudioOverviewTurn[] | undefined {
  const parsed = safeJsonParse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const turns = (parsed as { turns?: unknown }).turns;
  if (!Array.isArray(turns) || turns.length === 0) return undefined;
  const valid = turns.filter((t): t is AudioOverviewTurn => {
    const anyT: any = t;
    return (
      !!anyT &&
      typeof anyT === "object" &&
      (anyT.speaker === "HOST_A" || anyT.speaker === "HOST_B") &&
      typeof anyT.text === "string" &&
      anyT.text.trim().length > 0
    );
  });
  return valid.length > 0 ? valid : undefined;
}

/**
 * Splits a finished, cleaned assistant reply into topic sections for MessageGroup — purely
 * local text parsing, no AI call and no chat-wonder involvement (that path was tried and
 * dropped; see the MessageGroup handoff notes). Uses the reply's own markdown headings as
 * topic boundaries, the same way a human would skim it: prefer top-level (`# `) headings when
 * there are at least two of them (a multi-topic overview, each topic getting its own `#`);
 * otherwise fall back to second-level (`## `) headings when there are at least two of *those*
 * (a single-topic answer broken into `##` subsections, e.g. "Case overview" with several
 * `## `-headed parts) — never both levels at once, or a document that nests `##` subsections
 * *inside* each `#` topic would get shredded into one bubble per subsection instead of per
 * topic. Returns undefined (no split) for anything without a clear multi-section structure,
 * which is the normal case for a short or single-topic answer.
 */
export function splitIntoTopics(content: string): TopicSection[] | undefined {
  const h1Count = (content.match(/^#\s+.+$/gm) || []).length;
  const level = h1Count >= 2 ? 1 : (content.match(/^##\s+.+$/gm) || []).length >= 2 ? 2 : 0;
  if (level === 0) return undefined;

  const splitPoint = level === 1 ? /\n(?=#\s+)/g : /\n(?=##\s+)/g;

  const sections = content
    .split(splitPoint)
    .map((section) => section.trim())
    .filter(Boolean);
  if (sections.length < 2) return undefined;

  // Matches either level for the TITLE specifically (not the split-boundary regex above):
  // when splitting on `##`, the first section still opens with the document's lone `#` title
  // rather than a `##` line, and should show that as its title, not the "Topic N" fallback.
  const headingLine = /^#{1,2}\s+(.+)$/m;

  return sections.map((section, index) => {
    const headingMatch = section.match(headingLine);
    // A section with no heading of its own gets a numbered name in the answer's language: a Korean
    // answer's opening paragraph showed as "Topic 1" in the topics sidebar.
    const fallback = /[\uac00-\ud7af]/.test(content) ? `주제 ${index + 1}` : `Topic ${index + 1}`;
    const title = headingMatch?.[1]?.replace(/\*\*/g, "").trim() || fallback;
    return { title, content: section };
  });
}

/**
 * Parses one `[TRACE]{...}[/TRACE]` frame body (see chatWonder.ts's streamChatWonderMessage —
 * each frame arrives as its own standalone WS message, unlike the tagged blocks above that get
 * embedded inline in streamed prose). Returns the raw `{id, phase, tool?, label?, count?}` fields;
 * callers merge start/result pairs sharing an id into a single TraceStep themselves (see
 * chatWonder.ts), matching how the frontend's extractTraceSteps merges the live version.
 */
export function parseTraceFrame(
  message: string,
): { id: string; phase: string; tool?: string; label?: string; count?: number } | undefined {
  const body = message.replace(/^\[TRACE\]/, "").replace(/\[\/TRACE\]\s*$/, "");
  const parsed = safeJsonParse(body.trim());
  if (!parsed || typeof parsed !== "object" || typeof (parsed as any).id !== "string") return undefined;
  const anyV = parsed as any;
  return {
    id: anyV.id,
    phase: typeof anyV.phase === "string" ? anyV.phase : "",
    tool: typeof anyV.tool === "string" ? anyV.tool : undefined,
    label: typeof anyV.label === "string" ? anyV.label : undefined,
    count: typeof anyV.count === "number" ? anyV.count : undefined,
  };
}

/**
 * Chat Wonder's `{"type":"reasoning","session_id":...,"data":{...}}` typed WebSocket
 * message (see chat-wonder-v2-api's `_generate_reasoning_explanation` /
 * docs/handoffs/handoff-legal-reasoning-trace-integration-2026-08-28.md). Unlike
 * STRUCTURED_DATA/AUDIO_OVERVIEW_DATA, this isn't a `[TAG]`-prefixed string frame — the
 * whole WebSocket message is valid JSON on its own, so the caller passes the already-
 * parsed `.data` field here, not a raw string to extract from.
 */
export function parseReasoningPayload(data: unknown): ReasoningExplanation | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const anyV = data as any;
  if (typeof anyV.reasoning !== "string" || !anyV.reasoning.trim()) return undefined;
  const citation_reasons: CitationReason[] = Array.isArray(anyV.citation_reasons)
    ? anyV.citation_reasons.filter(
        (c: any): c is CitationReason =>
          !!c && typeof c === "object" && typeof c.title === "string" && typeof c.why_cited === "string",
      )
    : [];
  return { reasoning: anyV.reasoning, citation_reasons };
}

// Confidence view (chat-wonder-v2-api's confidence.py): every sentence of a legal answer classified
// by where it came from — QUOTED (near-verbatim from a source retrieved this turn), SOURCED (the
// model's own conclusion drawing on one), UNSOURCED (no source). Deterministic, no LLM judge; a
// provenance signal, never a correctness one. See docs/plans/confidence-view-integration.md.
export type ConfidenceTier = "QUOTED" | "SOURCED" | "UNSOURCED";

export interface ConfidenceSpan {
  /** The sentence as it renders (markdown stripped) — what the app matches against. */
  quote: string;
  tier: ConfidenceTier;
  /** "provenance" (sentence shading) or "citation" (a link, matched by `ref`). */
  source: string;
  why: string;
  /** For citation spans: the link's href (remapped to the Library href before persisting). */
  ref: string | null;
  /** Short code for `why` ("quoted" | "sourced" | "unsourced" | "citation"), so the app can show
   * localized hover text. Sent by chat-wonder's legal_kr path only. */
  why_code?: string;
}

export interface ConfidencePayload {
  v: 1;
  persona: string;
  model: string | null;
  coverage: "none" | "partial" | "full";
  spans: ConfidenceSpan[];
}

const CONFIDENCE_TIERS: readonly ConfidenceTier[] = ["QUOTED", "SOURCED", "UNSOURCED"];
/** Personas whose answers get Confidence view. Intake's spans mean "echoes something the client
 * said", which isn't useful to show, so they're dropped here rather than persisted (intake_kr
 * included). Whether a tenant's view is on is decided per tenant (confidenceViewEnabled). */
const CONFIDENCE_PERSONAS = new Set(["legal", "legal_uk", "legal_kr"]);
const WHY_CODES = new Set(["quoted", "sourced", "unsourced", "citation"]);

/**
 * Chat Wonder's `{"type":"confidence","v":1,...}` typed WebSocket message, sent right after
 * `__END__`. Unlike reasoning/decisions the payload is FLAT (no `data` wrapper), so the whole
 * parsed envelope is passed in. Validates shape only, drops invalid spans, and returns undefined
 * for anything unusable (wrong schema version, non-legal persona, no spans) — never throws.
 * Entropy `tokens` are deliberately not kept: production legal models (luna) never send them.
 */
export function parseConfidencePayload(envelope: unknown): ConfidencePayload | undefined {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return undefined;
  const e = envelope as any;
  if (e.v !== 1 || !Array.isArray(e.spans)) return undefined;
  if (typeof e.persona !== "string" || !CONFIDENCE_PERSONAS.has(e.persona)) return undefined;
  const spans: ConfidenceSpan[] = [];
  for (const s of e.spans) {
    if (!s || typeof s !== "object") continue;
    if (typeof s.quote !== "string" || !s.quote.trim()) continue;
    if (!CONFIDENCE_TIERS.includes(s.tier)) continue;
    spans.push({
      quote: s.quote,
      tier: s.tier,
      source: typeof s.source === "string" ? s.source : "provenance",
      why: typeof s.why === "string" ? s.why : "",
      ref: typeof s.ref === "string" && s.ref ? s.ref : null,
      // Only chat-wonder's legal_kr spans send one today; it lets the app show localized hover text.
      ...(typeof s.why_code === "string" && WHY_CODES.has(s.why_code) ? { why_code: s.why_code } : {}),
    });
  }
  if (spans.length === 0) return undefined;
  const coverage = e.coverage === "none" || e.coverage === "full" ? e.coverage : "partial";
  return { v: 1, persona: e.persona, model: typeof e.model === "string" ? e.model : null, coverage, spans };
}

// Decision Records (differentiation program, Phase 1) — the "Why?" behind one conclusion in a
// legal answer, already verified by chat-wonder-v2-api's legal_decisions.py before it ever
// reaches here (every rule link checked against the retrieved pool, every evidence reference
// checked against the attached exhibits) — see docs/plans/differentiation-program.md
// Workstream A. This app only re-validates shape, not content: it never re-derives `verified`.
export interface DecisionRule {
  title: string;
  url: string | null;
  verified: boolean;
}

export interface DecisionEvidence {
  doc: string;
  docId: string | null;
  pinpoint: string;
  quote: string | null;
  verified: boolean;
}

export interface DecisionAlternative {
  position: string;
  whyRejected: string;
  evidenceRef: string | null;
}

export interface DecisionRecordItem {
  anchor: string;
  conclusion: string;
  rule: DecisionRule[];
  evidenceFor: DecisionEvidence[];
  evidenceAgainst: DecisionEvidence[];
  alternatives: DecisionAlternative[];
  weighting: string;
  confidence: "high" | "medium" | "low";
  wouldChangeIf: string[];
}

export interface DecisionRecordsPayload {
  records: DecisionRecordItem[];
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function asDecisionEvidence(v: unknown): DecisionEvidence[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((e): e is Record<string, unknown> => !!e && typeof e === "object")
    .map((e) => ({
      doc: typeof e.doc === "string" ? e.doc : "",
      docId: typeof e.docId === "string" ? e.docId : null,
      pinpoint: typeof e.pinpoint === "string" ? e.pinpoint : "",
      quote: typeof e.quote === "string" ? e.quote : null,
      verified: e.verified === true,
    }));
}

/** Same calling convention as parseReasoningPayload: the whole `{"type":"decisions",...}`
 * WebSocket message is valid JSON on its own, so the caller passes the parsed `.data` field. */
export function parseDecisionsPayload(data: unknown): DecisionRecordsPayload | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const anyV = data as any;
  if (!Array.isArray(anyV.records)) return undefined;
  const records: DecisionRecordItem[] = anyV.records
    .filter((r: unknown): r is Record<string, unknown> => !!r && typeof r === "object")
    .filter((r: Record<string, unknown>) => typeof r.anchor === "string" && r.anchor.trim() && typeof r.conclusion === "string")
    .map((r: Record<string, unknown>) => ({
      anchor: r.anchor as string,
      conclusion: r.conclusion as string,
      rule: Array.isArray(r.rule)
        ? (r.rule as any[])
            .filter((x) => !!x && typeof x === "object" && typeof x.title === "string")
            .map((x) => ({ title: x.title as string, url: typeof x.url === "string" ? x.url : null, verified: x.verified === true }))
        : [],
      evidenceFor: asDecisionEvidence(r.evidenceFor),
      evidenceAgainst: asDecisionEvidence(r.evidenceAgainst),
      alternatives: Array.isArray(r.alternatives)
        ? (r.alternatives as unknown[])
            .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
            .map((x) => ({
              position: typeof x.position === "string" ? x.position : "",
              whyRejected: typeof x.whyRejected === "string" ? x.whyRejected : "",
              evidenceRef: typeof x.evidenceRef === "string" ? x.evidenceRef : null,
            }))
        : [],
      weighting: typeof r.weighting === "string" ? r.weighting : "",
      confidence: r.confidence === "high" || r.confidence === "low" ? r.confidence : "medium",
      wouldChangeIf: asStringArray(r.wouldChangeIf),
    }));
  if (!records.length) return undefined;
  return { records };
}

/**
 * Extracts a mind map structure from AI responses.
 * Supports [MINDMAP]...[/MINDMAP] wrapper, an unclosed tag (streaming cutoff),
 * and a bare JSON object fallback.
 */
export function extractMindMap(text: string): MindMapItem | undefined {
  const mindMapRegex = /\[MINDMAP\]([\s\S]*?)\[\/MINDMAP\]/i;
  const match = text.match(mindMapRegex);

  let jsonStr = "";
  if (match) {
    jsonStr = match[1].trim();
  } else {
    const openTagRegex = /\[MINDMAP\]([\s\S]*?)(?:\[TIMELINE\]|\[ILM_META\]|$)/i;
    const openMatch = text.match(openTagRegex);
    if (openMatch) {
      jsonStr = openMatch[1].trim();
    } else {
      const blocks = text.split(/[\r\n]{2,}/);
      for (const block of blocks.reverse()) {
        if (block.includes('"id"') && block.includes('"root"')) {
          const fallbackMatch = block.match(/(\{[\s\S]*\})/);
          if (fallbackMatch) {
            jsonStr = fallbackMatch[1].trim();
            break;
          }
        }
      }
    }
  }

  if (!jsonStr) return undefined;

  const cleaned = jsonStr
    .replace(/^﻿/, "")
    .replace(/^```json\s*/i, "")
    .replace(/```$/, "")
    // The model sometimes drops the quotes on the sources key (`,sources:[...]`), which is not JSON
    // and loses the whole map. That one key is repaired; nothing else is guessed.
    .replace(/([,{]\s*)sources\s*:/g, '$1"sources":')
    // A text value left without its quotes (`"label":Risks,"description"`) is quoted again, up to the
    // next key. Only the id, label and description keys, and only values that hold no quote mark.
    .replace(/"(id|label|description)":\s*(?!["[{])([^"]*?)\s*,(?="(?:id|label|description|sources|children|isRoot)":)/g, '"$1":"$2",')
    .trim();

  const repaired = repairEarlyClose(cleaned);
  const parsed = safeJsonParse(repaired);
  // After an early-close repair the branches under each heading sit beside it, so they go back under it.
  return normalizeMindMap(repaired === cleaned ? parsed : regroupUnderHeadings(parsed));
}

const MAP_HEADING_IDS = new Set(["legalBasis", "keyFacts", "remedies", "risks", "nextSteps"]);

/** Moves every first-level node that is not one of the five headings into the heading before it. */
function regroupUnderHeadings(tree: any): any {
  const top = tree?.children;
  if (!Array.isArray(top) || !top.some((n: any) => MAP_HEADING_IDS.has(n?.id))) return tree;
  const headings: any[] = [];
  for (const node of top) {
    if (MAP_HEADING_IDS.has(node?.id) || headings.length === 0) {
      headings.push({ ...node, children: Array.isArray(node?.children) ? [...node.children] : [] });
    } else {
      headings[headings.length - 1].children.push(node);
    }
  }
  return { ...tree, children: headings };
}

/** The model sometimes closes the tree one level too early (an extra `]}`) and then keeps adding
 * branches, so the JSON ends before its own text does. Where that is exactly what happened, the
 * surplus closing pair is dropped; any other malformed text is returned untouched. */
function repairEarlyClose(json: string): string {
  let current = json;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      JSON.parse(current);
      return current;
    } catch (err) {
      const at = Number(/after JSON at position (\d+)/.exec(err instanceof Error ? err.message : "")?.[1]);
      if (!Number.isFinite(at)) return json;
      const head = current.slice(0, at);
      const rest = current.slice(at);
      // Only closing brackets left over: the tree was already complete, so they are dropped.
      if (/^[\]}\s]*$/.test(rest)) {
        current = head;
        continue;
      }
      if (!rest.trimStart().startsWith(",") || !/\]\s*\}\s*$/.test(head)) return json;
      current = head.replace(/\]\s*\}\s*$/, "") + rest;
    }
  }
  return json;
}

/**
 * Chat Wonder tagged JSON. Used by contradiction scan and other REST extracts
 * that are not TIMELINE/MINDMAP-shaped.
 */
export function parseAiJson(str: string): unknown {
  return safeJsonParse(str);
}

/**
 * Strips [TIMELINE]...[/TIMELINE], [MINDMAP]...[/MINDMAP], and [TRACE]...[/TRACE] blocks
 * (closed or left open by a streaming cutoff) from AI response text before it's stored/
 * displayed. [TRACE] frames (the_server.py's glass-box research-step events — see
 * streaming_run_function_chain) are forwarded to the client as plain chunks the same way
 * [TIMELINE]/[MINDMAP] are — chatWonder.ts has no special handling for them either, they're
 * purely a display-layer concern — so without stripping them here, raw trace JSON gets baked
 * into the persisted Message.content forever (the live-streaming bubble already strips them
 * via mind-map-parser.ts's own copy of this function; this is what keeps the *saved* copy
 * clean once the turn settles and the transcript re-renders from history instead).
 */
export function stripStructuredBlocks(text: string): string {
  let cleaned = text
    .replace(/\[TIMELINE\][\s\S]*?\[\/TIMELINE\]/gi, "")
    .replace(/\[MINDMAP\][\s\S]*?\[\/MINDMAP\]/gi, "")
    .replace(/\[TRACE\][\s\S]*?\[\/TRACE\]/gi, "")
    .replace(/\[STRUCTURED_DATA\][\s\S]*?(?:\[DONE\]|$)/gi, "")
    .replace(/\[MINDMAP_DATA\][\s\S]*?(?:\[DONE\]|$)/gi, "")
    .replace(/\[DONE\]/gi, "");

  const startTags = [/\[TIMELINE\]/i, /\[MINDMAP\]/i, /\[TRACE\]/i];
  let firstTagIdx = -1;
  for (const tag of startTags) {
    const idx = cleaned.search(tag);
    if (idx !== -1 && (firstTagIdx === -1 || idx < firstTagIdx)) firstTagIdx = idx;
  }
  if (firstTagIdx !== -1) cleaned = cleaned.substring(0, firstTagIdx);

  return cleaned.trim();
}

/**
 * Removes // and /* *\/ comments and trailing commas, puts a comma between back-to-back
 * objects or arrays, and quotes a bare word given as a value ("status": OPEN, seen on UK dev,
 * Dec 30), but only outside JSON strings. Doing this with regexes over the whole text
 * cut every URL at its "//" (a "https://..." in a finding's source emptied the Legal Issues
 * pane on UK dev, Dec 30).
 */
export function tidyJsonOutsideStrings(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  const nextNonSpace = (from: number) => {
    let j = from;
    while (j < text.length && /\s/.test(text[j])) j++;
    return j;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close === -1 ? text.length : close + 1;
    } else if (ch === ":") {
      // A bare word as a value ("status": OPEN) is quoted; true, false and null stay as they are.
      out += ch;
      const j = nextNonSpace(i + 1);
      const word = text.slice(j).match(/^[A-Za-z_][A-Za-z0-9_]*/)?.[0];
      if (word && !["true", "false", "null"].includes(word)) {
        out += `${text.slice(i + 1, j)}"${word}"`;
        i = j + word.length - 1;
      }
    } else if (ch === ",") {
      const j = nextNonSpace(i + 1);
      if (text[j] !== "}" && text[j] !== "]") out += ch;
    } else if (ch === "}" || ch === "]") {
      out += ch;
      const j = nextNonSpace(i + 1);
      if ((ch === "}" && text[j] === "{") || (ch === "]" && text[j] === "[")) out += ", ";
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Robustly parses a JSON string that may contain unescaped control characters
 * or minor syntax slips from AI-generated content. Returns null on failure.
 */
function safeJsonParse(str: string): any {
  if (!str) return null;

  try {
    const firstBrace = str.indexOf("{");
    const firstBracket = str.indexOf("[");
    const start = firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket) ? firstBrace : firstBracket;

    const lastBrace = str.lastIndexOf("}");
    const lastBracket = str.lastIndexOf("]");
    const end = Math.max(lastBrace, lastBracket);

    let jsonPart = str;
    if (start !== -1 && end !== -1 && end > start) {
      jsonPart = str.substring(start, end + 1);
    }

    const sanitized = tidyJsonOutsideStrings(jsonPart.trim().replace(/^﻿/, ""));

    try {
      return JSON.parse(sanitized);
    } catch {
      let processed = "";
      let inQuote = false;
      let escaped = false;

      for (let i = 0; i < sanitized.length; i++) {
        const char = sanitized[i];

        if (char === '"' && !escaped) {
          if (inQuote) {
            let nextChar = "";
            let nextIdx = -1;
            for (let j = i + 1; j < sanitized.length; j++) {
              if (!/\s/.test(sanitized[j])) {
                nextChar = sanitized[j];
                nextIdx = j;
                break;
              }
            }
            // A quote then a comma only ends the string when JSON follows the comma — a quoted
            // word mid-sentence (`the ties were "satisfactory", then…`) is followed by prose.
            const proseAfterComma =
              nextChar === "," && !/^\s*(?:["{[\]}]|(?:-?\d[\d.eE+-]*|true|false|null)\s*[,}\]])/.test(sanitized.slice(nextIdx + 1));
            if ((nextChar && ![":", ",", "}", "]"].includes(nextChar)) || proseAfterComma) {
              processed += '\\"';
              continue;
            }
          }
          inQuote = !inQuote;
          processed += char;
        } else if (inQuote && !escaped) {
          if (char === "\n") processed += "\\n";
          else if (char === "\r") processed += "\\r";
          else if (char === "\t") processed += "\\t";
          else if (char === "\\") {
            escaped = true;
            processed += char;
          } else {
            const code = char.charCodeAt(0);
            if (code >= 32) processed += char;
          }
        } else {
          if (escaped) escaped = false;
          processed += char;
        }
      }

      processed = processed
        .replace(/\}\s*\{/g, "}, {")
        .replace(/\]\s*\[/g, "], [")
        .replace(/\}\s*\[/g, "}, [")
        .replace(/\]\s*\{/g, "], {");

      try {
        return JSON.parse(processed);
      } catch {
        let finalAttempt = processed.trim().replace(/,\s*$/, "");

        let isStringOpen = false;
        let isEscape = false;
        const stack: string[] = [];

        for (let i = 0; i < finalAttempt.length; i++) {
          const char = finalAttempt[i];
          if (isEscape) {
            isEscape = false;
            continue;
          }
          if (char === "\\") {
            isEscape = true;
            continue;
          }
          if (char === '"') {
            isStringOpen = !isStringOpen;
            continue;
          }
          if (!isStringOpen) {
            if (char === "{") stack.push("}");
            else if (char === "[") stack.push("]");
            else if (char === "}" || char === "]") {
              if (stack.length > 0 && stack[stack.length - 1] === char) stack.pop();
            }
          }
        }

        if (isStringOpen) finalAttempt += '"';
        while (stack.length > 0) finalAttempt += stack.pop();

        finalAttempt = finalAttempt
          .trim()
          .replace(/,\s*$/, "")
          .replace(/:\s*$/, "")
          .replace(/,\s*"\w*"\s*$/, "")
          .replace(/\{\s*"\w*"\s*$/, "{");

        try {
          return JSON.parse(finalAttempt);
        } catch {
          return null;
        }
      }
    }
  } catch {
    return null;
  }
}

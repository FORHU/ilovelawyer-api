import { FindingCategory, FindingTag } from "@prisma/client";
import { parseAiJson, tidyJsonOutsideStrings } from "./response-parser";
import { stripChatWonderNoise } from "./chat-wonder-noise";
import { isTagAllowed, WORKFLOW_TAGS } from "../constants";
import { BURDEN_PARTIES, BurdenParty } from "./legal-issue-jev";

const TAGS: Record<FindingCategory, string> = {
  LEGAL_ISSUE: "LEGAL_ISSUES",
  WEAKNESS: "WEAKNESSES",
  STRENGTH: "STRENGTHS",
  ATTACK_STRATEGY: "ATTACK_STRATEGY",
  DEFENSE_STRATEGY: "DEFENSE_STRATEGY",
};

const MAX_ITEMS = 8;
// Generous: a hard cut at 160 left labels stopping mid-sentence ("…and unsanded or unpainted").
const MAX_LABEL = 400;
const MAX_SOURCE_LABEL = 200;
const MAX_DETAIL = 300;

/** Collapses whitespace and, past `max`, cuts at the last word boundary with an ellipsis, so an
 * over-long label reads as shortened rather than as a sentence that just stops. */
export function clampText(value: string, max: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

export interface ParsedCaseFinding {
  category: FindingCategory;
  label: string;
  sourceLabel: string | null;
  /** The row's sub-line (Legal Issues: who bears the burden and why). */
  detail: string | null;
  /** The drafting model's own pill, kept only when it's one the category may use and not one of
   * the lawyer's workflow states (WORKFLOW_TAGS). */
  tag: FindingTag | null;
  /** Legal Issues only: the model's own burden call, which Jev's is compared against. */
  burden: BurdenParty | null;
}

/** Why a category's block gave no findings to save when it should have been read: the block isn't
 * in the reply, its body isn't a JSON array, or it is an array whose rows have no usable label
 * (a field other than "label", say). An empty array is not a problem: the model found nothing. */
export interface CaseFindingBlockProblem {
  category: FindingCategory;
  reason: "missing" | "not_json" | "no_usable_items";
  /** Length of the block's body, 0 when missing. */
  chars: number;
  /** Rows in the array, for no_usable_items. */
  rows?: number;
  /** The first row's field names (never its values), for no_usable_items. */
  keys?: string[];
  /** For not_json: JSON.parse's own message (a position and at most one character of the text),
   * the body's first character, and whether it holds a URL. */
  parseError?: string;
  startsWith?: string;
  hasUrl?: boolean;
}

export interface CaseFindingRead {
  /** As extractCaseFindings returns it. */
  findings: ParsedCaseFinding[] | undefined;
  problems: CaseFindingBlockProblem[];
}

/** The findings in a reply, and for each category that couldn't be read, why. Callers use the
 * problems to keep that category's saved rows instead of replacing them with nothing. */
export function readCaseFindings(text: string): CaseFindingRead {
  const cleaned = stripChatWonderNoise(text);
  const results: ParsedCaseFinding[] = [];
  const problems: CaseFindingBlockProblem[] = [];
  let anyTagFound = false;

  for (const category of Object.keys(TAGS) as FindingCategory[]) {
    const block = extractItemList(cleaned, TAGS[category]);
    if (block.problem) problems.push({ category, ...block.problem });
    const items = block.items;
    if (items === undefined) continue;
    anyTagFound = true;
    for (const item of items.slice(0, MAX_ITEMS)) {
      const status = item.status as FindingTag | null;
      const tag = status && isTagAllowed(category, status) && !WORKFLOW_TAGS.includes(status) ? status : null;
      const burden = category === "LEGAL_ISSUE" ? item.burden : null;
      results.push({ category, label: item.label, sourceLabel: item.sourceLabel, detail: item.detail, tag, burden });
    }
  }

  return { findings: anyTagFound ? results : undefined, problems };
}

/** `undefined` = no tagged blocks found/parseable at all. Empty array = the model found
 * nothing in every category. Mirrors extractCaseStrategy's shape/behavior. */
export function extractCaseFindings(text: string): ParsedCaseFinding[] | undefined {
  return readCaseFindings(text).findings;
}

interface ParsedItem {
  label: string;
  sourceLabel: string | null;
  detail: string | null;
  /** Upper-cased; checked against the category's allowed tags by the caller. */
  status: string | null;
  burden: BurdenParty | null;
}

function extractItemList(
  text: string,
  tag: string,
): { items: ParsedItem[] | undefined; problem?: Omit<CaseFindingBlockProblem, "category"> } {
  const re = new RegExp(`\\[${tag}\\]([\\s\\S]*?)\\[\\/${tag}\\]`, "i");
  const closed = text.match(re);
  let jsonStr = "";
  let found = false;
  if (closed) {
    found = true;
    jsonStr = closed[1].trim();
  } else {
    const open = text.match(
      new RegExp(`\\[${tag}\\]([\\s\\S]*?)(?:\\[(?:\\/)?[A-Z_]+\\]|$)`, "i"),
    );
    if (open) {
      found = true;
      jsonStr = open[1].trim();
    }
  }
  if (!found) return { items: undefined, problem: { reason: "missing", chars: 0 } };
  if (!jsonStr) return { items: undefined, problem: { reason: "not_json", chars: 0 } };

  jsonStr = jsonStr.replace(/^```(?:json)?\s*/i, "").replace(/```$/i, "").trim();
  let parsed = parseAiJson(jsonStr);
  // A wrapper object around the list ({"legal_issues": [...]}) is still the list.
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const lists = Object.values(parsed).filter(Array.isArray);
    if (lists.length === 1) parsed = lists[0];
  }
  if (!Array.isArray(parsed)) {
    return { items: undefined, problem: { reason: "not_json", chars: jsonStr.length, ...describeUnparsed(jsonStr) } };
  }

  const items: ParsedItem[] = [];
  const seen = new Set<string>();
  for (const row of parsed) {
    const item = normalizeItem(row);
    if (!item.label || seen.has(item.label.toLowerCase())) continue;
    seen.add(item.label.toLowerCase());
    items.push(item);
  }
  if (parsed.length > 0 && items.length === 0) {
    const first = parsed[0];
    const keys = first && typeof first === "object" ? Object.keys(first).slice(0, 10) : [typeof first];
    return { items, problem: { reason: "no_usable_items", chars: jsonStr.length, rows: parsed.length, keys } };
  }
  return { items };
}

/** Why a body didn't parse, without any of its text beyond one character. */
export function describeUnparsed(body: string): Pick<CaseFindingBlockProblem, "parseError" | "startsWith" | "hasUrl"> {
  let parseError: string | undefined;
  try {
    JSON.parse(tidyJsonOutsideStrings(body));
  } catch (err) {
    parseError = String((err as Error).message || err)
      .replace(/"[^"]{2,}"/g, '"…"')
      .slice(0, 80);
  }
  return { parseError, startsWith: body.charAt(0), hasUrl: /https?:\/\//i.test(body) };
}

function normalizeItem(row: unknown): ParsedItem {
  if (typeof row === "string") {
    return { label: clampText(row, MAX_LABEL), sourceLabel: null, detail: null, status: null, burden: null };
  }
  if (row && typeof row === "object" && "label" in row) {
    const r = row as { label: unknown; sourceLabel?: unknown; detail?: unknown; status?: unknown; burden?: unknown };
    const label = clampText(String(r.label), MAX_LABEL);
    const sourceLabel = typeof r.sourceLabel === "string" ? r.sourceLabel.trim().slice(0, MAX_SOURCE_LABEL) || null : null;
    const detail = typeof r.detail === "string" ? clampText(r.detail, MAX_DETAIL) || null : null;
    const status = typeof r.status === "string" ? r.status.trim().toUpperCase() || null : null;
    const burdenRaw = typeof r.burden === "string" ? r.burden.trim().toUpperCase() : "";
    // UNCLEAR is Jev's answer, not one the model is asked for — from the model it means no call.
    const burden =
      burdenRaw !== "UNCLEAR" && (BURDEN_PARTIES as readonly string[]).includes(burdenRaw) ? (burdenRaw as BurdenParty) : null;
    return { label, sourceLabel, detail, status, burden };
  }
  return { label: "", sourceLabel: null, detail: null, status: null, burden: null };
}

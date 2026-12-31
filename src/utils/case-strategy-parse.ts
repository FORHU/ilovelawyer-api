import { parseAiJson } from "./response-parser";
import { stripChatWonderNoise } from "./chat-wonder-noise";
import { resolveDocumentRef, type CaseDoc } from "./case-document-handles";

// Safety ceilings against a runaway reply, not a product limit: a real case has as many to-dos and
// key dates as its documents support (a large bundle has hundreds), so these sit far above any
// plausible answer. The prompt itself sets no count.
const MAX_ITEMS = { STRATEGY: 100, TODO: 300, DATES: 300 };
const MAX_LABEL = 160;
const MAX_SOURCE_LABEL = 200;

export interface ParsedKeyDate {
  title: string;
  date: string;
  documentId: string | null;
  pageNumber: number | null;
}

export interface ParsedStrategyItem {
  label: string;
  sourceLabel: string | null;
}

/** Each block is `undefined` when it was missing or unparseable in this reply — distinct from an
 * empty array (block present, model found nothing). A caller must not treat a missing block as
 * "now empty": that read a reply that dropped [STRATEGY] (or wrote broken JSON in it) as an empty
 * plan and deleted the case's Recommended approach while keeping the to-dos from the same reply. */
export interface ParsedCaseStrategy {
  strategy: ParsedStrategyItem[] | undefined;
  todos: ParsedStrategyItem[] | undefined;
  dates: ParsedKeyDate[] | undefined;
}

/** `undefined` = every tagged block missing or unparseable. */
export function extractCaseStrategy(text: string): ParsedCaseStrategy | undefined {
  const cleaned = stripChatWonderNoise(text, ["CONTRADICTIONS", "TIMELINE", "MINDMAP"]);
  const strategy = extractItemList(cleaned, "STRATEGY");
  const todos = extractItemList(cleaned, "TODOS");
  const dates = extractDateList(cleaned);
  if (strategy === undefined && todos === undefined && dates === undefined) return undefined;
  return {
    strategy: strategy?.slice(0, MAX_ITEMS.STRATEGY),
    todos: todos?.slice(0, MAX_ITEMS.TODO),
    dates: dates?.slice(0, MAX_ITEMS.DATES),
  };
}

/** Whether a reply's plan needs another try: its [STRATEGY] block was missing or unreadable, or
 * it came back empty while the same reply found to-dos — documents that call for next actions
 * support at least one recommended move, so an empty plan there is the model skipping the block. */
export function strategyNeedsRetry(parsed: ParsedCaseStrategy): boolean {
  return parsed.strategy === undefined || (parsed.strategy.length === 0 && (parsed.todos?.length ?? 0) > 0);
}

/** The better of two replies' plans: the retry's when the first had none it could use. */
export function pickStrategy(first: ParsedStrategyItem[] | undefined, retry: ParsedStrategyItem[] | undefined): ParsedStrategyItem[] | undefined {
  if (first?.length) return first;
  if (retry?.length) return retry;
  return first ?? retry;
}

/** Rewrites each item's `sourceLabel` to the exact name of the case document it means, so the
 * Terminal can open that file (it looks documents up by name). The model is asked for the name
 * but often writes the handle (`D3`), the list line (`D3 — ledger.xlsx`) or the name without its
 * extension. A label that matches no document is kept as written: still shown, just not a link. */
export function attachItemSources(items: ParsedStrategyItem[], ready: CaseDoc[]): ParsedStrategyItem[] {
  return items.map((item) => ({ ...item, sourceLabel: item.sourceLabel ? resolveSourceName(item.sourceLabel, ready) : null }));
}

function resolveSourceName(raw: string, ready: CaseDoc[]): string {
  const cleaned = raw.replace(/`/g, "").trim();
  const candidates = [cleaned, ...cleaned.split(/\s+[—–-]\s+/)];
  for (const candidate of candidates) {
    const id = resolveDocumentRef(candidate, ready);
    const doc = id ? ready.find((d) => d.id === id) : undefined;
    if (doc) return doc.name;
  }
  return raw.trim();
}

function extractItemList(text: string, tag: string): ParsedStrategyItem[] | undefined {
  const parsed = extractTaggedArray(text, tag);
  if (!parsed) return parsed === undefined ? undefined : [];

  const items: ParsedStrategyItem[] = [];
  const seen = new Set<string>();
  for (const row of parsed) {
    const item = normalizeItem(row);
    if (!item.label || seen.has(item.label.toLowerCase())) continue;
    seen.add(item.label.toLowerCase());
    items.push(item);
  }
  return items;
}

function extractDateList(text: string): ParsedKeyDate[] | undefined {
  const parsed = extractTaggedArray(text, "DATES");
  if (!parsed) return parsed === undefined ? undefined : [];

  const dates: ParsedKeyDate[] = [];
  const seen = new Set<string>();
  for (const row of parsed) {
    if (!row || typeof row !== "object") continue;
    const item = row as { title?: unknown; date?: unknown; label?: unknown; documentId?: unknown; pageNumber?: unknown };
    const title = normalizeLabel(item.title ?? item.label);
    const date = normalizeIsoDate(item.date);
    if (!title || !date) continue;
    const documentId = typeof item.documentId === "string" && item.documentId.trim() ? item.documentId.trim() : null;
    const pageNumber = typeof item.pageNumber === "number" && Number.isInteger(item.pageNumber) && item.pageNumber > 0 ? item.pageNumber : null;
    const key = `${title.toLowerCase()}|${date}`;
    if (seen.has(key)) continue;
    seen.add(key);
    dates.push({ title, date, documentId, pageNumber });
  }
  return dates;
}

/**
 * The model sometimes leaves the quotes off a text value (`"title": Factual witness statement,`), which
 * is not JSON and loses the whole block. Only the title, label and sourceLabel keys are repaired, only
 * where the value sits alone on its line, and a plain number, null or boolean is left as it is.
 */
function quoteBareTextValues(json: string): string {
  return json.replace(/("(?:title|label|sourceLabel)"\s*:\s*)(?!["[{])([^"\r\n]+?)\s*(,?)[ \t]*$/gm, (whole, key: string, value: string, comma: string) =>
    /^(?:-?\d+(?:\.\d+)?|null|true|false)$/.test(value) ? whole : `${key}${JSON.stringify(value)}${comma}`,
  );
}

function extractTaggedArray(text: string, tag: string): unknown[] | undefined | null {
  const re = new RegExp(`\\[${tag}\\]([\\s\\S]*?)\\[\\/${tag}\\]`, "i");
  const closed = text.match(re);
  let jsonStr = "";
  if (closed) {
    jsonStr = closed[1].trim();
  } else {
    const open = text.match(
      new RegExp(
        `\\[${tag}\\]([\\s\\S]*?)(?:\\[(?:\\/)?(?:STRATEGY|TODOS|DATES|CONTRADICTIONS|TIMELINE|MINDMAP|Sources)\\]|$)`,
        "i",
      ),
    );
    if (open) jsonStr = open[1].trim();
  }
  if (!jsonStr) return undefined;

  jsonStr = quoteBareTextValues(jsonStr.replace(/^```(?:json)?\s*/i, "").replace(/```$/i, "").trim());
  const parsed = parseAiJson(jsonStr);
  if (!Array.isArray(parsed)) return undefined;
  return parsed;
}

function normalizeLabel(row: unknown): string {
  if (typeof row === "string") return row.replace(/\s+/g, " ").trim().slice(0, MAX_LABEL);
  if (row && typeof row === "object" && "label" in row) {
    return String((row as { label: unknown }).label)
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_LABEL);
  }
  return "";
}

function normalizeItem(row: unknown): ParsedStrategyItem {
  if (typeof row === "string") {
    return { label: row.replace(/\s+/g, " ").trim().slice(0, MAX_LABEL), sourceLabel: null };
  }
  if (row && typeof row === "object" && "label" in row) {
    const r = row as { label: unknown; sourceLabel?: unknown };
    const label = String(r.label).replace(/\s+/g, " ").trim().slice(0, MAX_LABEL);
    const sourceLabel = typeof r.sourceLabel === "string" ? r.sourceLabel.trim().slice(0, MAX_SOURCE_LABEL) || null : null;
    return { label, sourceLabel };
  }
  return { label: "", sourceLabel: null };
}

function normalizeIsoDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^(\d{4}-\d{2}-\d{2})/);
  if (!match) return null;
  const date = new Date(`${match[1]}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  return match[1];
}

/** Each key date's documentId — a handle (D1…), or an id or name the model wrote instead —
 * resolved to one of `ready`; a date that matches no document keeps no source rather than a
 * dangling reference. */
export function attachKeyDateDocuments(dates: ParsedKeyDate[], ready: CaseDoc[]): ParsedKeyDate[] {
  return dates.map((item) => ({ ...item, documentId: item.documentId ? resolveDocumentRef(item.documentId, ready) : null }));
}

/** One row per event: the same event on the same date, titled alike, came back once for each
 * document that mentions it (the KR test case's lease end date showed three times, from the lease,
 * the demand letter and the landlord's reply). The first row is kept, with its source; titles
 * match ignoring case, spacing and punctuation. Different events on one date all stay. */
export function oncePerEvent(dates: ParsedKeyDate[]): ParsedKeyDate[] {
  const seen = new Set<string>();
  return dates.filter((item) => {
    const key = `${item.date}|${item.title.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "")}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const HANGUL_CHARS = /[가-힣ᄀ-ᇿ㄰-㆏]/gu;
const LATIN_LETTERS = /[A-Za-z]/g;

/** Whether a key date's title is in the language the run asked for (KR cases: "ko" or "en",
 * ilovelawyer-api#920). An English title may keep a Korean name or a quoted Korean term
 * ("Notice sent to 김철수"), so it only has to be mostly English: some English words, and no more
 * Korean letters than English ones. A Korean title has Korean in it. No language asked: anything
 * goes. */
export function keyDateTitleFits(title: string, language: string | undefined): boolean {
  if (language !== "en" && language !== "ko") return true;
  const hangul = title.match(HANGUL_CHARS)?.length ?? 0;
  if (language === "ko") return hangul > 0;
  const latin = title.match(LATIN_LETTERS)?.length ?? 0;
  return /[A-Za-z]{2,}/.test(title) && latin >= hangul;
}

/** How many of a reply's key dates have a title in another language than the one asked for. */
export function wrongLanguageKeyDates(dates: ParsedKeyDate[] | undefined, language: string | undefined): number {
  return (dates ?? []).filter((d) => !keyDateTitleFits(d.title, language)).length;
}

/** The key dates to keep after a retry: whichever reply has them, and when both do, the one with
 * fewer titles in the wrong language (the first reply on a tie). */
export function pickKeyDates(
  first: ParsedKeyDate[] | undefined,
  retry: ParsedKeyDate[] | undefined,
  language: string | undefined,
): ParsedKeyDate[] | undefined {
  if (first === undefined) return retry;
  if (retry === undefined) return first;
  return wrongLanguageKeyDates(retry, language) < wrongLanguageKeyDates(first, language) ? retry : first;
}

/** The blocks a retry asks for again: the plan when strategyNeedsRetry says so, and the key dates
 * when they were missing or titled in the wrong language. To-dos are never asked for alone, since
 * a reply missing only them leaves nothing the panel can't keep. */
export function strategyRetryBlocks(parsed: ParsedCaseStrategy, wrongLanguageDates: number): ("STRATEGY" | "DATES")[] {
  const blocks: ("STRATEGY" | "DATES")[] = [];
  if (strategyNeedsRetry(parsed)) blocks.push("STRATEGY");
  if (parsed.dates === undefined || wrongLanguageDates > 0) blocks.push("DATES");
  return blocks;
}

/** Added to the prompt for the retry, so it asks only for the blocks that need another try
 * instead of rewriting all three: a shorter reply, and the rest of the first one is kept. */
export function missingBlocksReminder(blocks: ("STRATEGY" | "DATES")[]): string {
  const tags = blocks.map((b) => `[${b}]`).join(" and ");
  return `

## RETRY
Your last reply needs ${blocks.length > 1 ? "these blocks" : "this block"} again: ${tags}. Reply now with only ${tags}, in the format above${blocks.includes("DATES") ? ", with every title in the language asked for" : ""}. Leave out every other block.`;
}

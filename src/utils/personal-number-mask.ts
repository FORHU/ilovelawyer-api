import { createHmac, randomBytes } from "crypto";
import logger from "./logger";
import { maskResidentNumbers } from "./kr-resident-number";
import { getAiMaskScope, type AiMaskScope } from "../lib/ai-mask-scope";

/**
 * Philippine government ID numbers hidden from text before it goes to an AI model (feature 13 of
 * the PH lawyer features plan). The lawyer's stored documents, messages and notes keep the real
 * numbers: only the copy sent to the model is masked. Korea keeps its own rule
 * (kr-resident-number.ts), which also runs on storage there.
 *
 * Formats, from each issuing agency's own published material (checked 27 Dec 2026):
 * - PhilSys Number (PSN): 12 digits; PhilSys Card Number (PCN): 16 digits. PSA, "PSA begins
 *   issuance of PSN and PhilID to successful registrants" (psa.gov.ph).
 * - TIN: 9 digits (BIR RMC 58-91), shown with a branch code: 3 digits on older forms, 5 on current
 *   ones ("The last 5 digits of the 14-digit TIN refers to the branch code", BIR Form 2550-DS
 *   guidelines, January 2025).
 * - SSS number: 10 digits written 2-7-1 (SSS, MySSS member registration guide, May 2022:
 *   "SS Number 34-0123456-7").
 * - PhilHealth Identification Number (PIN): 12 digits written 2-9-1 (PhilHealth, guidelines for
 *   Claim Form 1: "a 12 digit number", "following the 2-9-1 format", e.g. 07-123456789-1).
 * - Pag-IBIG Membership ID (MID): 12 digits (Pag-IBIG Member's Data Form HQP-PFF-039 V10: "a unique
 *   12-digit number series assigned to a registered member"). The Fund doesn't publish a grouping,
 *   so any spacing is accepted.
 *
 * A bare run of digits is hidden only right after one of these labels, so G.R. numbers, case
 * numbers, peso amounts and phone numbers stay. Three written forms are distinctive enough to hide
 * with no label: SSS 2-7-1, PhilHealth 2-9-1 and a TIN with its branch code (3-3-3-3 or 3-3-3-5).
 */
export type PersonalNumberType = "PHILSYS" | "TIN" | "SSS" | "PHILHEALTH" | "PAGIBIG" | "KR_RESIDENT";

export interface PersonalNumberHit {
  type: PersonalNumberType;
  count: number;
  /** One short hash per number found (PH rule), so a turn that sends the same number to the AI
   * several times (title, reply, follow-ups) counts it once. Held in memory only, never stored. */
  keys?: string[];
}

export interface PersonalNumberMaskResult {
  text: string;
  hits: PersonalNumberHit[];
}

/** What a hidden number becomes in the text the model reads. */
export const HIDDEN_LABEL: Record<Exclude<PersonalNumberType, "KR_RESIDENT">, string> = {
  PHILSYS: "[PhilSys number hidden]",
  TIN: "[TIN hidden]",
  SSS: "[SSS number hidden]",
  PHILHEALTH: "[PhilHealth number hidden]",
  PAGIBIG: "[Pag-IBIG MID hidden]",
};

interface LabelledDetector {
  type: Exclude<PersonalNumberType, "KR_RESIDENT">;
  /** Matches the label itself. Abbreviations are upper case only, so "mid-January" or a "pin" stay. */
  label: string;
  /** Digit counts (separators removed) this label accepts. */
  lengths: number[];
}

// Order matters: a longer, more specific label must come before one it contains.
const LABELLED: LabelledDetector[] = [
  { type: "PHILSYS", label: String.raw`(?:[Pp]hil[Ss]ys(?:\s+[Cc]ard)?(?:\s+[Nn]umber)?|PhilID|PSN|PCN|[Nn]ational\s+ID)`, lengths: [12, 16] },
  { type: "TIN", label: String.raw`(?:TIN|[Tt]ax(?:payer)?\s+[Ii]dentification\s+[Nn](?:o\.?|umber))`, lengths: [9, 12, 14] },
  { type: "SSS", label: String.raw`(?:SSS|SS\s+[Nn]o\.?|SS\s+[Nn]umber|[Ss]ocial\s+[Ss]ecurity\s+[Nn](?:o\.?|umber))`, lengths: [10] },
  { type: "PHILHEALTH", label: String.raw`(?:[Pp]hil[Hh]ealth(?:\s+(?:PIN|ID|[Nn]o\.?|[Nn]umber))?)`, lengths: [12] },
  { type: "PAGIBIG", label: String.raw`(?:[Pp]ag-?[Ii][Bb][Ii][Gg](?:\s+(?:MID|ID|[Nn]o\.?|[Nn]umber))?|HDMF|MID)`, lengths: [12] },
];

// Between the label and the number: words and punctuation ("No.:", "number is", "#"), no digits,
// no line break, kept short so a label doesn't reach a number in a later sentence.
const CONNECTOR = String.raw`[^\d\n]{0,24}?`;
// The number: 9 to 16 digits with optional single spaces, hyphens or dots between groups.
const NUMBER = String.raw`\d(?:[ .-]?\d){8,15}`;

const LABELLED_PATTERNS = LABELLED.map((d) => ({
  ...d,
  regex: new RegExp(String.raw`(?<![A-Za-z])(${d.label})(${CONNECTOR})(${NUMBER})(?![\d])`, "g"),
}));

const UNLABELLED: { type: Exclude<PersonalNumberType, "KR_RESIDENT">; regex: RegExp }[] = [
  { type: "SSS", regex: /(?<![\d-])\d{2}-\d{7}-\d(?![\d-])/g },
  { type: "PHILHEALTH", regex: /(?<![\d-])\d{2}-\d{9}-\d(?![\d-])/g },
  { type: "TIN", regex: /(?<![\d-])\d{3}-\d{3}-\d{3}-(?:\d{5}|\d{3})(?![\d-])/g },
];

function addHit(hits: Map<PersonalNumberType, number>, type: PersonalNumberType, n = 1) {
  hits.set(type, (hits.get(type) ?? 0) + n);
}

// Keyed with a secret made fresh each time the process starts: a plain hash of a 9-digit TIN could be
// reversed by trying every number, and these keys only need to match within one chat turn.
const NUMBER_KEY_SECRET = randomBytes(32);
function numberKey(type: PersonalNumberType, number: string): string {
  return createHmac("sha256", NUMBER_KEY_SECRET).update(`${type}:${number.replace(/\D/g, "")}`).digest("hex").slice(0, 16);
}

/** Hides Philippine ID numbers in `text`. Always runs; callers decide whether it applies. */
export function maskPhilippineIdNumbers(text: string): PersonalNumberMaskResult {
  if (!text || !/\d/.test(text)) return { text, hits: [] };
  const hits = new Map<PersonalNumberType, number>();
  const keys = new Map<PersonalNumberType, string[]>();
  const found = (type: PersonalNumberType, number: string) => {
    addHit(hits, type);
    keys.set(type, [...(keys.get(type) ?? []), numberKey(type, number)]);
  };
  let out = text;
  for (const d of LABELLED_PATTERNS) {
    out = out.replace(d.regex, (match, label: string, connector: string, number: string) => {
      const digits = number.replace(/\D/g, "").length;
      if (!d.lengths.includes(digits)) return match;
      found(d.type, number);
      return `${label}${connector}${HIDDEN_LABEL[d.type]}`;
    });
  }
  for (const d of UNLABELLED) {
    out = out.replace(d.regex, (number: string) => {
      found(d.type, number);
      return HIDDEN_LABEL[d.type];
    });
  }
  return { text: out, hits: [...hits].map(([type, count]) => ({ type, count, keys: keys.get(type) })) };
}

/**
 * The personal-number rule for a tenant: KR's resident numbers (unchanged from
 * maskResidentNumbers), PH's ID numbers, nothing elsewhere. `opts.ph` false skips the PH rule.
 */
export function maskPersonalNumbers(
  text: string,
  tenantCode: string | null | undefined,
  opts: { ph?: boolean } = {},
): PersonalNumberMaskResult {
  if (tenantCode === "KR") {
    const masked = maskResidentNumbers(text, tenantCode);
    const count = masked === text ? 0 : (masked.match(/\*{7}/g)?.length ?? 0);
    return { text: masked, hits: count ? [{ type: "KR_RESIDENT", count }] : [] };
  }
  if (tenantCode === "PH" && opts.ph !== false) return maskPhilippineIdNumbers(text);
  return { text, hits: [] };
}

/**
 * Masks text at the point it leaves the API for an AI model (chat-wonder, Jev, embeddings). KR
 * behaves exactly as maskResidentNumbers did here. PH ID numbers are hidden for a PH tenant, and
 * also when the caller doesn't know the tenant (Jev, embeddings), since those patterns are
 * label-anchored or PH-only forms. A firm that switched PH masking off (OrganizationAiSettings,
 * read into the active AiMaskScope) gets its text sent as is. Hits are added to the active scope's
 * tally, so a chat turn can record what was hidden (AiRedactionCount); values are never kept.
 */
export function maskForAi(text: string, tenantCode?: string | null): string {
  if (!text) return text;
  const scope = getAiMaskScope();
  const tenant = tenantCode ?? scope?.tenantCode ?? null;
  let result: PersonalNumberMaskResult;
  if (tenant === "KR") {
    result = maskPersonalNumbers(text, "KR");
  } else if ((tenant === "PH" || tenant === null) && scope?.phIdMasking !== false) {
    result = maskPhilippineIdNumbers(text);
  } else {
    return text;
  }
  if (result.hits.length) {
    if (scope?.tally) for (const hit of result.hits) countInScope(scope, hit);
    if (tenant !== "KR") logger.info("PH ID numbers hidden before AI", { hits: result.hits.map(({ type, count }) => ({ type, count })) });
  }
  return result.text;
}

/** Adds a hit to the scope's tally, counting each distinct number once per scope: one chat turn
 * sends the same message to the AI more than once (the reply, the title), and the lawyer should
 * read "1 TIN hidden", not 4. Hits without keys (KR) are added as they come. */
function countInScope(scope: AiMaskScope, hit: PersonalNumberHit) {
  if (!scope.tally) return;
  if (!hit.keys?.length) return addHit(scope.tally, hit.type, hit.count);
  const seen = (scope.seen ??= new Set<string>());
  const fresh = hit.keys.filter((k) => !seen.has(k));
  for (const k of fresh) seen.add(k);
  if (fresh.length) addHit(scope.tally, hit.type, new Set(fresh).size);
}

/** maskForAi over every string inside a plain JSON-like value (Jev requests). */
export function maskForAiDeep<T>(value: T, tenantCode?: string | null): T {
  if (typeof value === "string") return maskForAi(value, tenantCode) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => maskForAiDeep(v, tenantCode)) as unknown as T;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = maskForAiDeep(v, tenantCode);
    return out as T;
  }
  return value;
}

/** Turns a scope's tally into the stored shape: { TIN: 2, SSS: 1 }. */
export function tallyToCounts(tally: Map<PersonalNumberType, number>): Record<string, number> {
  return Object.fromEntries([...tally].filter(([, n]) => n > 0));
}

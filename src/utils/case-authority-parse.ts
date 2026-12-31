import { AuthorityKind, AuthorityStance } from "@prisma/client";
import { parseAiJson } from "./response-parser";
import { stripChatWonderNoise } from "./chat-wonder-noise";
import { clampText, describeUnparsed } from "./case-finding-parse";

/** At most this many suggestions per ground and per case, so the pane stays a short list. */
export const MAX_AUTHORITIES_PER_GROUND = 2;
export const MAX_AUTHORITIES = 10;

export interface ParsedAuthoritySuggestion {
  /** 0-based index into the grounds list the prompt gave. */
  groundIndex: number;
  kind: AuthorityKind;
  stance: AuthorityStance;
  citation: string;
  title: string | null;
  rationale: string | null;
}

const KINDS = new Set<string>(["STATUTE", "CASE"]);
const STANCES = new Set<string>(["STATUTE", "ON_POINT", "ADVERSE"]);

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = clampText(value, max);
  return cleaned || null;
}

function readAuthorityBlock(reply: string): { list: unknown[] | null; found: boolean; body: string } {
  const cleaned = stripChatWonderNoise(reply);
  const block = cleaned.match(/\[AUTHORITIES\]([\s\S]*?)(?:\[\/AUTHORITIES\]|$)/i);
  if (!block) {
    // The tag left off but the list there on its own still counts, if it looks like this list.
    const bare = cleaned.match(/\[\s*\{[\s\S]*\}\s*\]/);
    const list = bare ? parseAiJson(bare[0]) : null;
    const looksRight = Array.isArray(list) && list.some((r) => r && typeof r === "object" && "citation" in r);
    return { list: looksRight ? (list as unknown[]) : null, found: false, body: "" };
  }
  const body = block[1].trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/i, "").trim();
  let parsed = parseAiJson(body);
  // A wrapper object around the list ({"authorities": [...]}) is still the list.
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const lists = Object.values(parsed).filter(Array.isArray);
    if (lists.length === 1) parsed = lists[0];
  }
  return { list: Array.isArray(parsed) ? parsed : null, found: true, body };
}

/** Why a reply gave no [AUTHORITIES] list, for the log: sizes, whether the block is there, and
 * JSON.parse's message, never the reply's text beyond one character. */
export function describeAuthorityReply(reply: string) {
  const { found, body } = readAuthorityBlock(reply);
  return {
    replyChars: reply.length,
    blockFound: found,
    ...(found ? { chars: body.length, ...describeUnparsed(body) } : { hasUrl: /https?:\/\//i.test(reply) }),
  };
}

/**
 * Reads the [AUTHORITIES] block of a Law & Precedent suggestion reply. Rows with an unknown kind,
 * a ground number outside 1..groundCount or no citation are dropped; a statute's stance is always
 * STATUTE and a case's is never STATUTE (ON_POINT if the model said STATUTE). Returns null when
 * the block is missing or isn't a JSON array, so the caller can tell "no reply" from "none found".
 */
export function extractAuthoritySuggestions(reply: string, groundCount: number): ParsedAuthoritySuggestion[] | null {
  const parsed = readAuthorityBlock(reply).list;
  if (!parsed) return null;

  const out: ParsedAuthoritySuggestion[] = [];
  const perGround = new Map<number, number>();
  const seen = new Set<string>();
  for (const row of parsed) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const ground = typeof r.ground === "number" ? r.ground : Number(r.ground);
    if (!Number.isInteger(ground) || ground < 1 || ground > groundCount) continue;
    const kind = typeof r.kind === "string" ? r.kind.toUpperCase() : "";
    if (!KINDS.has(kind)) continue;
    const citation = text(r.citation, 200);
    if (!citation) continue;
    const key = `${ground}|${citation.toLowerCase()}`;
    if (seen.has(key)) continue;
    const count = perGround.get(ground) ?? 0;
    if (count >= MAX_AUTHORITIES_PER_GROUND) continue;
    const said = typeof r.stance === "string" ? r.stance.toUpperCase() : "";
    const stance: AuthorityStance =
      kind === "STATUTE" ? "STATUTE" : said === "ADVERSE" ? "ADVERSE" : STANCES.has(said) ? "ON_POINT" : "ON_POINT";
    seen.add(key);
    perGround.set(ground, count + 1);
    out.push({
      groundIndex: ground - 1,
      kind: kind as AuthorityKind,
      stance,
      citation,
      title: text(r.title, 200),
      rationale: text(r.rationale, 400),
    });
    if (out.length >= MAX_AUTHORITIES) break;
  }
  return out;
}

/** Adds the cases from a cases-only second ask to the first list, keeping its limits: at most
 * MAX_AUTHORITIES_PER_GROUND per ground, MAX_AUTHORITIES in all, no citation twice on a ground.
 * Anything but a case in the second list is ignored, since the first already had the statutes. */
export function addCaseSuggestions(
  first: ParsedAuthoritySuggestion[],
  more: ParsedAuthoritySuggestion[],
): ParsedAuthoritySuggestion[] {
  const out = [...first];
  const perGround = new Map<number, number>();
  const seen = new Set<string>();
  for (const s of out) {
    perGround.set(s.groundIndex, (perGround.get(s.groundIndex) ?? 0) + 1);
    seen.add(`${s.groundIndex}|${s.citation.toLowerCase()}`);
  }
  for (const s of more) {
    if (out.length >= MAX_AUTHORITIES) break;
    if (s.kind !== "CASE") continue;
    const key = `${s.groundIndex}|${s.citation.toLowerCase()}`;
    const count = perGround.get(s.groundIndex) ?? 0;
    if (seen.has(key) || count >= MAX_AUTHORITIES_PER_GROUND) continue;
    seen.add(key);
    perGround.set(s.groundIndex, count + 1);
    out.push(s);
  }
  return out;
}

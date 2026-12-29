import { AuthorityKind, AuthorityStance } from "@prisma/client";
import { parseAiJson } from "./response-parser";
import { stripChatWonderNoise } from "./chat-wonder-noise";
import { clampText } from "./case-finding-parse";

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

/**
 * Reads the [AUTHORITIES] block of a Law & Precedent suggestion reply. Rows with an unknown kind,
 * a ground number outside 1..groundCount or no citation are dropped; a statute's stance is always
 * STATUTE and a case's is never STATUTE (ON_POINT if the model said STATUTE). Returns null when
 * the block is missing or isn't a JSON array, so the caller can tell "no reply" from "none found".
 */
export function extractAuthoritySuggestions(reply: string, groundCount: number): ParsedAuthoritySuggestion[] | null {
  const cleaned = stripChatWonderNoise(reply);
  const block = cleaned.match(/\[AUTHORITIES\]([\s\S]*?)(?:\[\/AUTHORITIES\]|$)/i);
  if (!block) return null;
  const jsonStr = block[1].trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/i, "").trim();
  const parsed = parseAiJson(jsonStr);
  if (!Array.isArray(parsed)) return null;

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

import { LawCategory } from "@prisma/client";
import { getLawSourceProvider } from "../legal/law-source/law-source.registry";
import logger from "./logger";
import { libraryHref } from "./law-library-href";
import type { ConfidencePayload } from "./response-parser";

/**
 * KR citation links: a Korean answer cites statutes and decisions BY NAME, never as a link
 * (chat-wonder's legal_prompt_kr.txt — the Korean Law MCP has no stable per-article URL). This
 * finds those citations, resolves each to a KR Library item through KrLawSourceProvider, and turns
 * it into a Library link, so KR citations open in-app and carry Confidence view's citation ring
 * like PH and UK.
 *
 * The patterns and the `kr:` key format are the SAME as chat-wonder-v2-api's confidence.py
 * (KR_STATUTE_CITATION_RE / KR_CASE_CITATION_RE / find_kr_citations): chat-wonder sends citation
 * spans keyed `kr:law:근로기준법:제23조` / `kr:case:2023다12345`, and the hrefMap returned here maps
 * those keys to the Library links as saved. Change both together.
 *
 * Off unless KR_CITATION_LINKS_ENABLED=true, because it changes every KR answer whether or not
 * Confidence view is on.
 */

export function krCitationLinksEnabled(): boolean {
  return process.env.KR_CITATION_LINKS_ENABLED === "true";
}

const HANGUL = "\\uac00-\\ud7a3";

/** 「근로기준법」 제23조, 「근로기준법」 제23조제1항, 근로기준법 제23조의2 제3호. A bare (unbracketed)
 * name must be one Hangul word ending in 법/법률/령/규칙. */
const KR_STATUTE_CITATION_RE = new RegExp(
  `(?:「([^」\\n]{1,60})」|(?<![${HANGUL}])([${HANGUL}]{1,30}(?:법률|법|령|규칙)))` +
    `\\s*제\\s*(\\d+)\\s*조(?:\\s*의\\s*(\\d+))?` +
    `(?:\\s*제?\\s*(\\d+)\\s*항)?(?:\\s*제?\\s*(\\d+)\\s*호)?`,
  "gu",
);

/** 대법원 2023다12345, 2023두54914, 서울고등법원 2019나2034567, 2020헌마123. */
const KR_CASE_CITATION_RE = new RegExp(
  `(?:(대법원|헌법재판소|[${HANGUL}]{2,10}(?:고등|지방|행정|가정|회생)법원(?:\\s*[${HANGUL}]{1,6}지원)?)\\s*)?` +
    `(?<![\\d${HANGUL}])(\\d{2,4}[${HANGUL}]{1,3}\\d{1,7})(?!\\d)`,
  "gu",
);

/** Hangul after a number in ordinary prose that would otherwise read as a case-type marker. */
const NOT_CASE_MARKERS = new Set(
  "년 월 일 개 개월 명 회 건 원 만원 억 억원 시 분 초 세 살 차 층 호 항 조 장 절 편 관 번 위 등 퍼센트 배 주 주일 년도 년간 일간".split(" "),
);

export interface KrCitation {
  /** The citation exactly as written in the answer. */
  label: string;
  /** "kr:law:근로기준법:제23조" | "kr:case:2023다12345" — chat-wonder's span ref. */
  key: string;
  kind: "law" | "case";
  /** Statute name (spaces removed), or the case number. */
  name: string;
  /** "제23조" / "제23조의2" — statutes only. */
  article?: string;
  start: number;
  end: number;
}

const compact = (s: string) => s.normalize("NFC").replace(/\s+/g, "");

/** A stored case number in the citation's form: law.go.kr writes lower-court numbers as
 * "서울행정법원-2025-구합-53785", which a citation writes "2025구합53785". */
function caseNumberKey(caseNumber: string | null | undefined): string {
  const bare = compact(caseNumber ?? "").replace(/[-‐–—.]/g, "");
  return bare.match(/\d{2,4}[\uac00-\ud7a3]{1,3}\d{1,7}$/u)?.[0] ?? bare;
}

/** Every statute or case citation by name in `text`, in order. */
export function findKrCitations(text: string): KrCitation[] {
  const found: KrCitation[] = [];
  for (const m of text.matchAll(KR_STATUTE_CITATION_RE)) {
    const name = compact(m[1] ?? m[2] ?? "");
    const article = `제${m[3]}조${m[4] ? `의${m[4]}` : ""}`;
    const raw = m[0];
    const label = raw.trim();
    const start = m.index! + raw.indexOf(label);
    found.push({ label, key: `kr:law:${name}:${article}`, kind: "law", name, article, start, end: start + label.length });
  }
  for (const m of text.matchAll(KR_CASE_CITATION_RE)) {
    const num = m[2];
    const numStart = m.index! + m[0].lastIndexOf(num);
    if (found.some((c) => c.kind === "law" && numStart >= c.start && numStart < c.end)) continue;
    if (NOT_CASE_MARKERS.has(num.replace(/\d/g, ""))) continue;
    const label = m[0].trim();
    const start = m.index! + m[0].indexOf(label);
    found.push({ label, key: `kr:case:${num}`, kind: "case", name: num, start, end: start + label.length });
  }
  return found.sort((a, b) => a.start - b.start);
}

export interface KrResolution {
  /** The Library route id — `Law.id` for KR (KrLawSourceProvider.krRow). */
  routeId: string;
  category: LawCategory;
  section?: string | null;
}

export type KrCitationResolver = (citation: KrCitation) => Promise<KrResolution | null>;

/** Resolves through the KR Library itself: a statute by exact name (search_law), opened at the
 * cited article; a decision by exact case number. KrLawSourceProvider caches every search page,
 * so a repeat citation costs no MCP call. Anything that isn't an exact match is unresolved. */
export const resolveKrCitation: KrCitationResolver = async (citation) => {
  const provider = getLawSourceProvider("KR");
  if (citation.kind === "law") {
    const result = await provider.search({ category: "REPUBLIC_ACT", q: citation.name, limit: 5 });
    const hit = result.items.find((item) => compact(item.title ?? "") === citation.name);
    return hit ? { routeId: hit.id, category: "REPUBLIC_ACT", section: citation.article ?? null } : null;
  }
  const result = await provider.search({ category: "JURISPRUDENCE", q: citation.name, limit: 5 });
  const hit = result.items.find((item) => caseNumberKey(item.case_number) === citation.name);
  return hit ? { routeId: hit.id, category: "JURISPRUDENCE" } : null;
};

export interface KrRewriteResult {
  content: string;
  rewrittenCount: number;
  attemptedCount: number;
  strippedCount: number;
  /** chat-wonder's `kr:` key -> the Library href it was linked to, or null when unresolved (that
   * citation stays plain text, and remapConfidenceCitations drops its span). */
  hrefMap?: Map<string, string | null>;
  /** The citation labels that became links. The app skips link text when shading, so these are
   * removed from Confidence view's sentence quotes (stripLinkedCitationsFromQuotes). */
  linkedLabels?: string[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Any markdown link or HTML anchor, whatever its href (relative Library links included). */
const ANY_MD_LINK_RE = /\[(?:[^\[\]]|\[[^\[\]]*\])+\]\([^)\s]+\)/g;
const ANY_HTML_LINK_RE = /<a\b[^>]*>[\s\S]*?<\/a>/gi;

/** Character ranges already inside a link or code, where a citation must not be linked again. */
function protectedRanges(content: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const re of [ANY_MD_LINK_RE, ANY_HTML_LINK_RE, /`[^`\n]*`/g]) {
    for (const m of content.matchAll(re)) ranges.push([m.index!, m.index! + m[0].length]);
  }
  return ranges;
}

/** Links each KR citation that resolves to the KR Library, within `timeoutMs` (whatever hasn't
 * resolved by then stays plain text, like an unresolved PH/UK citation). Never throws. */
export async function rewriteKrCitationLinks(
  content: string,
  resolve: KrCitationResolver = resolveKrCitation,
  timeoutMs = 4_500,
): Promise<KrRewriteResult> {
  try {
    const guarded = protectedRanges(content);
    const citations = findKrCitations(content).filter((c) => !guarded.some(([s, e]) => c.start < e && c.end > s));
    if (citations.length === 0) return { content, rewrittenCount: 0, attemptedCount: 0, strippedCount: 0 };

    const byKey = new Map<string, KrCitation>();
    for (const c of citations) if (!byKey.has(c.key)) byKey.set(c.key, c);

    const resolutions = new Map<string, KrResolution | null>();
    const resolveAll = Promise.all(
      [...byKey.entries()].map(async ([key, citation]) => {
        try {
          resolutions.set(key, await resolve(citation));
        } catch (err) {
          logger.warn("KR citation link rewrite: resolution failed for one citation, it stays plain text", { err, key });
          resolutions.set(key, null);
        }
      }),
    );
    await Promise.race([resolveAll, sleep(timeoutMs)]);

    const hrefMap = new Map<string, string | null>();
    for (const key of byKey.keys()) {
      const r = resolutions.get(key);
      hrefMap.set(key, r ? libraryHref("KR", r.routeId, r.category, r.section) : null);
    }

    let rewritten = content;
    let rewrittenCount = 0;
    let strippedCount = 0;
    const linkedLabels = new Set<string>();
    // Right to left, so earlier indices stay valid.
    for (const c of [...citations].reverse()) {
      const href = hrefMap.get(c.key);
      if (!href) {
        strippedCount += 1;
        continue;
      }
      rewritten = `${rewritten.slice(0, c.start)}[${c.label}](${href})${rewritten.slice(c.end)}`;
      rewrittenCount += 1;
      linkedLabels.add(c.label);
    }
    return {
      content: rewritten,
      rewrittenCount,
      attemptedCount: byKey.size,
      strippedCount,
      hrefMap,
      linkedLabels: [...linkedLabels],
    };
  } catch (err) {
    logger.warn("KR citation link rewrite: failed, keeping the answer as written", { err });
    return { content, rewrittenCount: 0, attemptedCount: 0, strippedCount: 0 };
  }
}

/** Removes linked citation text from Confidence view's sentence quotes. chat-wonder keeps a KR
 * citation inside its sentence's quote (so the sentence still matches when the citation is NOT
 * linked); once it is a link, the app's shading skips link text, so the quote has to skip it too.
 * Longest labels first, so 「근로기준법」 제23조제1항 goes before 「근로기준법」 제23조. */
export function stripLinkedCitationsFromQuotes(payload: ConfidencePayload, labels: readonly string[]): ConfidencePayload {
  if (!labels.length) return payload;
  const ordered = [...labels].sort((a, b) => b.length - a.length);
  const spans = payload.spans.flatMap((span) => {
    if (span.source === "citation") return [span];
    let quote = span.quote;
    for (const label of ordered) quote = quote.split(label).join("");
    quote = quote.replace(/\s+/g, " ").trim();
    if (quote === span.quote) return [span];
    // Nothing but the citation (and punctuation) left: there's no prose to shade.
    return /[\p{L}\p{N}]/u.test(quote) ? [{ ...span, quote }] : [];
  });
  return { ...payload, spans };
}

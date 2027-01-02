import { createHash } from "node:crypto";
import CaseAccess from "../utils/case-access";
import CaseRepo from "../repositories/case.repository";
import CaseAuthorityRepo from "../repositories/case-authority.repository";
import CaseFindingRepo from "../repositories/case-finding.repository";
import DocumentRepo from "../repositories/document.repository";
import CitationCheckSvc from "./citation-check.service";
import { getChatWonderSessionId, streamChatWonderMessage } from "../utils/chatWonder";
import { newTraceRun } from "./trace-collector.service";
import { buildFactExcerptPack, wrapExtractedText } from "../utils/case-document-excerpts";
import { PANE_FULL_TEXT_INLINE } from "../constants/chatWonder.constants";
import { addCaseSuggestions, describeAuthorityReply, extractAuthoritySuggestions, MAX_AUTHORITIES_PER_GROUND, ParsedAuthoritySuggestion } from "../utils/case-authority-parse";
import { ukJurisdictionRoleLabel } from "../legal/uk/prompts/uk-jurisdiction-role-label";
import { TenantCode } from "../types/tenant-code";
import logger from "../utils/logger";

/** Tenants whose citations CitationCheckSvc.resolveAuthority can check against a real source. */
const SUGGESTING_TENANTS = new Set<TenantCode>(["UK", "PH"]);

/** Citation lookups run at most this many at a time: one model reply can suggest several per issue. */
const RESOLVE_CONCURRENCY = 4;
/** Added to the second ask. UK dev, Dec 30: both replies to the plain prompt were about 600
 * characters of prose with no [AUTHORITIES] block. The legal persona's rules have it say so in
 * words when it can't verify a citation; here that has to be an empty block instead. */
const AUTHORITIES_REMINDER = `

## REMINDER
Your last reply had no [AUTHORITIES] block, so nothing could be read from it. Reply now with only the [AUTHORITIES] block: the citations you confirmed, or an empty array.`;
/** Added to a second ask when the first list had no case at all. UK dev, Dec 30: a run suggested
 * 3 authorities, all Housing Act 2004 sections, and no case, though the issues (deposit
 * protection, a withheld deposit) have well-known Court of Appeal decisions. */
const CASES_REMINDER = `

## CASES
Your list had statutes only. Reply now with only the [AUTHORITIES] block listing reported cases ("kind": "CASE") for the legal issues above: the leading decision on each issue that has one, found with case_law_search and checked with citations_resolve. Leave out an issue that has no case on point. If you confirmed none, reply with the block holding an empty array.`;
/** Extra asks when a reply has no readable [AUTHORITIES] list. */
const NO_USABLE_REPLY_RETRIES = 1;

/** How a suggestion run ended, for the case refresh's lawPrecedent step. */
export type AuthoritySuggestionOutcome = "unsupported" | "noIssues" | "unchanged" | "saved" | "noUsableReply" | "failed";

/** What a suggestion run is made from. The same key as the last saved run means the same legal
 * issues, tenant, UK jurisdiction and documents, so the model would be asked the same thing again. */
export function authorityInputKey(
  grounds: { category?: string; label: string; detail: string | null }[],
  tenantCode: TenantCode,
  ukJurisdiction: string | null | undefined,
  documentIds: string[],
): string {
  const issues = grounds.map((g) => [g.label.trim().toLowerCase(), (g.detail ?? "").trim()]);
  return createHash("sha256").update(JSON.stringify([tenantCode, ukJurisdiction ?? null, issues, [...documentIds].sort()])).digest("hex");
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** How a citation should look in the reply. A case goes by its citation alone: the UK resolver only
 * takes a bare neutral citation ("[2022] UKSC 34") and rejects one with the case name in front. */
function caseCitationExample(tenantCode: TenantCode): string {
  return tenantCode === "PH"
    ? `the statute's standard citation for a statute, the G.R. number such as "G.R. No. 123456" for a case.`
    : `"Housing Act 2004, s 213" for a statute, the neutral citation such as "[2022] UKSC 34" for a case.`;
}

export function buildAuthoritySuggestionPrompt(
  grounds: { label: string; detail: string | null }[],
  tenantCode: TenantCode,
  ukJurisdiction?: string | null,
): string {
  const forum = tenantCode === "UK" ? ukJurisdictionRoleLabel(ukJurisdiction) : "a Philippine";
  const list = grounds.map((g, i) => `${i + 1}. ${g.label}${g.detail ? ` (${g.detail})` : ""}`).join("\n");
  return `[legal ai]

## ROLE
LEGAL_REVIEW_REQUIRED: You are listing the statutes and reported cases that bear on each legal issue in ${forum} case, for a lawyer to check. Every citation you give is looked up in the official source; one that can't be found is thrown away, so give only citations you are sure exist, in their standard form.

## LEGAL ISSUES
${list}

## TASK
For each legal issue above, give up to ${MAX_AUTHORITIES_PER_GROUND} authorities that a lawyer would rely on or have to answer: the statute section that governs it, and the leading reported case on it. Look for the case with case_law_search; most issues that reach a court have one, so give it whenever you can confirm it. Leave an issue out when you don't know an authority for it. Do not invent citations.

## HOW TO CHECK
You may use your legal research tools (for example citations_resolve, legislation_search, case_law_search) to confirm a citation before you list it. List only the ones you confirmed. This list is read by software, not by a person, so your whole reply is the block below: no explanation, no notes about what you could not verify, no questions. An issue whose authority you could not confirm is simply left out. If you confirmed none, reply with the block holding an empty array.

## OUTPUT
Reply with this one block and nothing else. No markdown, no [Sources].

[AUTHORITIES]
[]
[/AUTHORITIES]

The block is a JSON array of objects: {"ground": 1, "kind": "STATUTE", "citation": "...", "title": "...", "stance": "STATUTE", "rationale": "..."}.
- "ground": the number of the legal issue above.
- "kind": "STATUTE" for legislation or a statutory instrument, "CASE" for a reported decision.
- "citation": the standard citation alone, with no case name in front: ${caseCitationExample(tenantCode)}
- "title": the Act's short title or the case name.
- "stance": "STATUTE" for legislation; for a case, "ON_POINT" if it supports this side on the issue, "ADVERSE" if the other side would rely on it.
- "rationale": one line on how it bears on the issue (max 200 characters).
If you know none: leave the array empty.
`;
}

export default class CaseAuthorityAiSvc {
  /** Whether Law & Precedent gets AI-suggested authorities on this site (UK and PH; a KR case's
   * authorities come from the lawyer's own citation checks). */
  static suggestsFor(tenantCode: TenantCode): boolean {
    return SUGGESTING_TENANTS.has(tenantCode);
  }

  /**
   * Fills Law & Precedent with AI-suggested authorities for the case's current legal issues
   * (LEGAL_ISSUE findings), replacing the earlier AI suggestions and leaving the lawyer's own
   * authorities alone. Only citations that CitationCheckSvc.resolveAuthority finds in the official
   * source are kept, so nothing invented reaches the pane. Run after the legal issues are saved
   * (CaseFindingAiSvc), so each suggestion is pinned to a ground that exists. UK and PH only.
   * Skipped when the legal issues, tenant, UK jurisdiction and documents are the same as for the
   * last saved run (authorityInputKey): the suggestions already on the pane came from the same
   * input, and replaceAiFindings keeps them pinned to the issues' new ids. `force` redoes it anyway.
   * Never throws: a failure here must not fail the findings run that called it.
   */
  static async suggestForGrounds(caseId: string, opts: { force?: boolean } = {}): Promise<AuthoritySuggestionOutcome> {
    try {
      const tenantCode = await CaseAccess.resolveTenantCode(caseId);
      if (!SUGGESTING_TENANTS.has(tenantCode)) return "unsupported";
      const grounds = await CaseFindingRepo.list(caseId, "LEGAL_ISSUE");
      if (grounds.length === 0) {
        await CaseAuthorityRepo.replaceAiAuthorities(caseId, []);
        await CaseRepo.setLawPrecedentInputKey(caseId, null);
        return "noIssues";
      }
      const ukJurisdiction = tenantCode === "UK" ? await CaseAccess.resolveUkJurisdiction(caseId) : null;
      const docs = await DocumentRepo.listAllByCase(caseId);
      const ready = docs.filter((d) => d.ragStatus === "READY").map((d) => ({ id: d.id, name: d.name }));
      const inputKey = authorityInputKey(grounds, tenantCode, ukJurisdiction, ready.map((d) => d.id));
      if (!opts.force && inputKey === (await CaseRepo.getLawPrecedentInputKey(caseId))) {
        logger.info("Law & Precedent suggestions unchanged", { caseId });
        return "unchanged";
      }
      const pack = await buildFactExcerptPack(ready);
      const prompt = `${buildAuthoritySuggestionPrompt(grounds, tenantCode, ukJurisdiction)}${
        pack.text ? `\n${wrapExtractedText("The facts of the case, for context only.", pack.text)}\n` : ""
      }`;
      const grounding = { caseDocumentIds: ready.map((d) => d.id), caseDocumentChunkIds: pack.chunkIds, inlineFullText: PANE_FULL_TEXT_INLINE };
      const trace = newTraceRun("caseFindings", caseId);
      const sessionId = await getChatWonderSessionId();
      const ask = async (text: string) => {
        const result = await streamChatWonderMessage(sessionId, text, () => {}, undefined, grounding, undefined, tenantCode, undefined, undefined, undefined, { skipLegalVerify: true, trace });
        return String(result.content || "");
      };
      // The model sometimes answers without a readable [AUTHORITIES] list (UK dev, Dec 30: one
      // run read 4 suggestions, the next none), so it gets one more try before the pane gives up.
      let reply = await ask(prompt);
      let suggestions = extractAuthoritySuggestions(reply, grounds.length);
      for (let attempt = 1; !suggestions && attempt <= NO_USABLE_REPLY_RETRIES; attempt++) {
        logger.warn("Law & Precedent suggestions: no usable reply, asking again", { caseId, attempt, ...describeAuthorityReply(reply) });
        reply = await ask(`${prompt}${AUTHORITIES_REMINDER}`);
        suggestions = extractAuthoritySuggestions(reply, grounds.length);
      }
      if (!suggestions) {
        logger.warn("Law & Precedent suggestions: no usable reply", { caseId, ...describeAuthorityReply(reply) });
        return "noUsableReply";
      }
      // A list with no case gets one cases-only ask, so a statute-only answer doesn't leave the
      // pane without case law. Its cases are added to the statutes, within the same limits.
      if (!suggestions.some((s) => s.kind === "CASE")) {
        const more = extractAuthoritySuggestions(await ask(`${prompt}${CASES_REMINDER}`), grounds.length);
        if (more) suggestions = addCaseSuggestions(suggestions, more);
      }
      const rows = await CaseAuthorityAiSvc.verify(suggestions, grounds, tenantCode);
      await CaseAuthorityRepo.replaceAiAuthorities(caseId, rows);
      await CaseRepo.setLawPrecedentInputKey(caseId, inputKey);
      const cases = (list: { kind: string }[]) => list.filter((s) => s.kind === "CASE").length;
      logger.info("Law & Precedent suggestions saved", {
        caseId, suggested: suggestions.length, kept: rows.length, suggestedCases: cases(suggestions), keptCases: cases(rows),
      });
      return "saved";
    } catch (err) {
      logger.warn("Law & Precedent suggestions failed", { err, caseId });
      return "failed";
    }
  }

  /** Keeps the suggestions whose citation resolves to a real source, pinned to their ground. */
  static async verify(
    suggestions: ParsedAuthoritySuggestion[],
    grounds: { id: string }[],
    tenantCode: TenantCode,
  ) {
    const resolved = await mapWithConcurrency(suggestions, RESOLVE_CONCURRENCY, async (s) => {
      try {
        return { s, r: await CitationCheckSvc.resolveAuthority(s.citation, tenantCode) };
      } catch {
        return { s, r: null };
      }
    });
    return resolved
      .filter(({ r }) => !!r?.lawId)
      .map(({ s, r }) => ({
        kind: s.kind,
        stance: s.stance,
        title: s.title ?? r!.authority?.title ?? s.citation,
        citation: s.citation,
        rationale: s.rationale,
        findingId: grounds[s.groundIndex]?.id ?? null,
        resolvedLawId: r!.lawId,
      }));
  }
}

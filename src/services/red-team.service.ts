import { krCaseAnalysisLanguage } from "../utils/case-analysis-language";
import { beforeChatWonderRetry } from "../utils/chat-wonder-retry";
import { assertCaseRefreshCurrent } from "./case-refresh-write";
import CaseChangeRun from "./case-change-run.service";
import { diffRedTeam } from "../utils/case-change-delta";
import CaseAccess from "../utils/case-access";
import CaseSnapshotSvc from "./case-snapshot.service";
import RedTeamRepo from "../repositories/red-team.repository";
import { getChatWonderSessionId, streamChatWonderMessage } from "../utils/chatWonder";
import { newTraceRun } from "./trace-collector.service";
import { getRedTeamPromptBuilder } from "../legal/prompt-registry";
import { extractRedTeamClaims } from "../utils/red-team-claims-parse";
import { extractRedTeamArguments, RedTeamSourceItem } from "../utils/red-team-arguments-parse";
import { RedTeamPromptData } from "../constants/red-team.constants";
import { isRedTeamJevEnabled, verifyRedTeamArgumentsWithJev, RedTeamJevContext } from "../utils/red-team-jev";
import { formatContradiction, formatParty, formatTimelineEntry, formatWitness } from "../utils/case-jev-context";
import HttpError from "../utils/http-error";
import OrganizationRepo from "../repositories/organization.repository";
import AiGenerationLockSvc from "./ai-generation-lock.service";
import logger from "../utils/logger";

// A real 4-section threat assessment (procedural attacks + 3-5 cross-exam questions +
// substantive vulnerabilities + damages analysis, each with citations) legitimately runs
// well past a few thousand words. The previous 16000-char cap cut a genuine response off
// mid-word; this one is generous enough that it should only ever bite runaway output.
const MAX_CONTENT_CHARS = 60000;

// If content still needs cutting, cut at the last paragraph break instead of mid-sentence,
// and say so — better than silently handing back an assessment that just stops mid-word.
function truncateGracefully(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastBreak = cut.lastIndexOf("\n\n");
  const safe = lastBreak > max * 0.5 ? cut.slice(0, lastBreak) : cut;
  return `${safe}\n\n*(Response truncated — exceeded the display limit. Regenerate for a fresh attempt.)*`;
}

/** Every case item the prompt shows the model, as the citable sources for [ARGUMENTS]. */
function sourceItems(data: RedTeamPromptData): RedTeamSourceItem[] {
  return [
    ...data.legalIssues.map((label) => ({ kind: "LEGAL_ISSUE" as const, label })),
    ...data.weaknesses.map((label) => ({ kind: "WEAKNESS" as const, label })),
    ...data.contradictions.flatMap((c) => [
      { kind: "CONTRADICTION" as const, label: c.leftExcerpt },
      { kind: "CONTRADICTION" as const, label: c.rightExcerpt },
    ]),
    ...data.timeline.map((t) => ({ kind: "TIMELINE" as const, label: t.title })),
    ...data.documents.map((d) => ({ kind: "DOCUMENT" as const, label: d.name })),
    ...data.witnesses.map((w) => ({ kind: "WITNESS" as const, label: w.name })),
    ...data.damages.filter((d) => d.description).map((d) => ({ kind: "DAMAGE" as const, label: d.description! })),
    ...data.parties.map((p) => ({ kind: "PARTY" as const, label: p.name })),
  ];
}

/** The same case data the prompt showed the author model, as the state Jev judges against. */
export function jevContext(data: RedTeamPromptData, opponent: string | null): RedTeamJevContext {
  return {
    opponent,
    legalIssues: data.legalIssues,
    weaknesses: data.weaknesses,
    contradictions: data.contradictions.map(formatContradiction),
    timeline: data.timeline.map(formatTimelineEntry),
    witnesses: data.witnesses.map(formatWitness),
    parties: data.parties.map(formatParty),
  };
}

function cleanContent(text: string): string {
  const stripped = text
    .replace(/__END__$/g, "")
    .replace(/\[Sources\][\s\S]*$/i, "")
    .replace(/\[RELATED_QUERIES\][\s\S]*?\[\/RELATED_QUERIES\]/gi, "")
    .replace(/\[RELATED_CASES\][\s\S]*$/i, "")
    // [CLAIMS] is extracted separately (extractRedTeamClaims) before this runs — the lawyer
    // reads the assessment prose, never the raw attribution JSON.
    .replace(/\[CLAIMS\][\s\S]*?\[\/CLAIMS\]/gi, "")
    .replace(/\[CLAIMS\][\s\S]*$/gi, "")
    // Same for [ARGUMENTS] (extractRedTeamArguments) — rendered as the ranked list, not as text.
    .replace(/\[ARGUMENTS\][\s\S]*?\[\/ARGUMENTS\]/gi, "")
    .replace(/\[ARGUMENTS\][\s\S]*$/gi, "")
    .trim();
  return truncateGracefully(stripped, MAX_CONTENT_CHARS);
}

export default class RedTeamSvc {
  static async get(caseId: string, userId: string) {
    await CaseAccess.loadAccessibleCase(caseId, userId);
    return RedTeamRepo.get(caseId);
  }

  /** Attacks the case's own structured findings (Legal Issues, Weaknesses, Contradictions,
   * Witnesses, Damages, Evidence & Timeline) rather than re-reading raw document text — the
   * prompt is built entirely from CaseSnapshotSvc.get(), matching "Zero Hallucination: base
   * attacks ONLY on the data provided in the prompt." No grounding/case-document-ids are
   * sent to Chat Wonder, so it can't reach past what's already been reviewed and entered. */
  /** Fast, synchronous half of a queued generate — access check + claiming the
   * AiGenerationJob row — called from the controller before handing off to
   * AiGenerationQueue, so a 403/409 surfaces immediately instead of after an enqueue. */
  static async beginQueued(caseId: string, userId: string): Promise<void> {
    await CaseAccess.assertCanEdit(caseId, userId);
    await AiGenerationLockSvc.assertAnalysisIdle(caseId);
    await AiGenerationLockSvc.begin(caseId, "redTeam");
  }

  /** Run by AiGenerationQueue's worker after beginQueued has already claimed the job row. */
  static async runQueued(caseId: string, userId: string): Promise<void> {
    // The lawyer's Regenerate: the "What changed" modal then describes this run (CaseChangeRun).
    await AiGenerationLockSvc.finishWith(caseId, "redTeam", () =>
      CaseChangeRun.regenerate(
        caseId,
        userId,
        "redTeam",
        () => RedTeamRepo.get(caseId),
        () => RedTeamSvc.generateInner(caseId, userId),
        (before, after) => diffRedTeam(before, after),
      ),
    );
  }

  /** The analysis refresh's Red Team step (CaseRefreshSvc), holding the same "redTeam" lock as
   * the lawyer's Regenerate. Nobody edits an assessment, so it is always rebuilt — except on a
   * case with no findings and no contradictions yet, where there is nothing to attack and an
   * empty assessment would only be noise. */
  static async generateFromDocuments(caseId: string, userId: string): Promise<{ skipped: boolean }> {
    const promptData = await RedTeamSvc.promptDataFor(caseId, userId);
    if (!promptData.legalIssues.length && !promptData.weaknesses.length && !promptData.contradictions.length) {
      return { skipped: true };
    }
    await AiGenerationLockSvc.run(caseId, "redTeam", () => RedTeamSvc.generateInner(caseId, userId));
    return { skipped: false };
  }

  /** The case data the red-team prompt is built from — also what Jev judges against, and what
   * scripts/jev-red-team-benchmark.ts --harvest snapshots, so all three see the same input. */
  static async promptDataFor(caseId: string, userId: string): Promise<RedTeamPromptData> {
    const snapshot = await CaseSnapshotSvc.get(caseId, userId);
    return {
      caseName: snapshot.case.caseName,
      actionType: snapshot.case.actionType,
      // Case.jurisdiction is the case's own free-text court/venue field — unrelated to the
      // tenant code (which only selects which PH/UK prompt template to render).
      jurisdiction: snapshot.case.jurisdiction,
      // UK tenant only — read by buildUKRedTeamPrompt to pick England & Wales / Scotland /
      // Northern Ireland framing; ignored by the PH builder.
      ukJurisdiction: snapshot.case.ukJurisdiction,
      parties: snapshot.case.parties,
      legalIssues: snapshot.findings.filter((f) => f.category === "LEGAL_ISSUE").map((f) => f.label),
      weaknesses: snapshot.findings.filter((f) => f.category === "WEAKNESS").map((f) => f.label),
      documents: snapshot.documents.map((d) => ({ name: d.name })),
      timeline: snapshot.timeline.map((t) => ({ title: t.title, occurredOn: t.occurredOn })),
      contradictions: snapshot.evidence.contradictions.map((c) => ({
        kind: c.kind,
        leftValue: c.leftValue,
        rightValue: c.rightValue,
        leftExcerpt: c.leftExcerpt,
        rightExcerpt: c.rightExcerpt,
      })),
      witnesses: snapshot.witnesses.map((w) => ({ name: w.name, role: w.role })),
      // Only accepted entries: an AI proposal no lawyer has accepted isn't part of the claim yet.
      damages: snapshot.damages
        .filter((d) => d.accepted)
        .map((d) => ({
          kind: d.kind,
          title: d.title,
          description: d.description,
          amount: d.amount,
          done: d.done,
          dueDate: d.dueDate,
        })),
      damagesTotals: snapshot.damagesSummary.headCount
        ? {
            currency: snapshot.damagesSummary.currency,
            total: snapshot.damagesSummary.total,
            awarded: snapshot.damagesSummary.awarded,
          }
        : null,
    };
  }

  private static async generateInner(caseId: string, userId: string) {
    const tenantCode = await CaseAccess.resolveTenantCode(caseId);
    const buildRedTeamPrompt = getRedTeamPromptBuilder(tenantCode);
    const promptData = await RedTeamSvc.promptDataFor(caseId, userId);
    const replyLanguage = await krCaseAnalysisLanguage(caseId, tenantCode);
    const prompt = buildRedTeamPrompt(promptData, replyLanguage);

    // A single blocking REST call (callChatWonderRest) waits for the entire response before
    // returning — a real 4-section threat assessment routinely takes long enough to generate
    // that Cloudflare's edge proxy (in front of Chat Wonder) times the connection out (524)
    // before it finishes, independent of any timeout set in this app's own HTTP client. The
    // streaming WS path avoids that: it's how the interactive Chat feature already handles
    // AI responses that might take a while.
    // One trace run for both attempts: a retry on a fresh session adds to the same entry in the AI Reasoning pane.
    const trace = newTraceRun("redTeam", caseId, userId);
    let sessionId = await getChatWonderSessionId();
    let result: { content: string };
    try {
      result = await streamChatWonderMessage(sessionId, prompt, () => {}, undefined, undefined, undefined, tenantCode, undefined, undefined, replyLanguage, { trace });
    } catch (err) {
      await beforeChatWonderRetry(err);
      sessionId = await getChatWonderSessionId();
      result = await streamChatWonderMessage(sessionId, prompt, () => {}, undefined, undefined, undefined, tenantCode, undefined, undefined, replyLanguage, { trace });
    }

    // Extracted from the raw reply before cleanContent strips the [CLAIMS] block out of it.
    const claims = extractRedTeamClaims(result.content);
    let args = extractRedTeamArguments(
      result.content,
      sourceItems(promptData),
      promptData.parties.map((p) => p.name),
    );
    // Jev re-rates the author model's own strength/impact against the case data (see red-team-jev.ts).
    if (args && args.arguments.length > 0 && isRedTeamJevEnabled()) {
      args = await verifyRedTeamArgumentsWithJev(args, jevContext(promptData, args.opponent));
    }

    const content = cleanContent(result.content);
    logger.info("Chat Wonder red team assessment reply", {
      caseId,
      contentChars: content.length,
      claimCount: claims?.length ?? 0,
      argumentCount: args?.arguments.length ?? null,
      jevRated: isRedTeamJevEnabled(),
    });
    if (!content) throw new HttpError("Chat Wonder returned no assessment text", 502);

    await assertCaseRefreshCurrent(caseId);
    const row = await RedTeamRepo.upsert(caseId, content, claims, args);
    await OrganizationRepo.writeAudit({ caseId, actorId: userId, action: "redTeam.generate", payload: { id: row.id } });
    return row;
  }
}

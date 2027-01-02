import { assertCaseRefreshCurrent, caseRefreshInputs } from "./case-refresh-write";
import { streamPaneTurn } from "../utils/chat-wonder-call";
import { RefreshProgress } from "../types/case-refresh";
import { refreshCorpus } from "../utils/case-refresh-progress";
import { isJobStale } from "../utils/ai-generation-lock.utils";
import ConsentSvc from "./consent.service";
import CaseChangeRun from "./case-change-run.service";
import { diffFindings, diffLawPrecedent } from "../utils/case-change-delta";
import CaseChangeReads from "./case-change-reads";
import CaseAccess from "../utils/case-access";
import DocumentRepo from "../repositories/document.repository";
import CaseFindingRepo from "../repositories/case-finding.repository";
import CaseRepo from "../repositories/case.repository";
import AiGenerationJobRepo from "../repositories/ai-generation-job.repository";
import { FindingCategory } from "@prisma/client";
import { FINDINGS_FORMAT_VERSION } from "../constants";
import HttpError from "../utils/http-error";
import { newTraceRun } from "./trace-collector.service";
import { getCaseFindingPromptBuilder } from "../legal/prompt-registry";
import { krCaseAnalysisLanguage } from "../utils/case-analysis-language";
import { readCaseFindings } from "../utils/case-finding-parse";
import { buildFactExcerptPack, wrapExtractedText } from "../utils/case-document-excerpts";
import { PANE_FULL_TEXT_INLINE } from "../constants/chatWonder.constants";
import AiGenerationLockSvc from "./ai-generation-lock.service";
import FindingJevSvc from "./finding-jev.service";
import CaseAuthorityAiSvc from "./case-authority-ai.service";
import logger from "../utils/logger";

// A findings run that failed this recently isn't retried on open — a case whose documents keep
// failing to parse would otherwise re-run on every Terminal load.
const OUTDATED_RETRY_AFTER_MS = 60 * 60 * 1000;

/** The findings panels with their own Regenerate: all five. */
export type RegenerableCategory = "LEGAL_ISSUE" | "WEAKNESS" | "STRENGTH" | "ATTACK_STRATEGY" | "DEFENSE_STRATEGY";
/** Each panel's own job kind, so only that panel shows its Regenerate running. */
export const CATEGORY_REGENERATE_KIND = {
  LEGAL_ISSUE: "legalIssueRegenerate",
  WEAKNESS: "weaknessRegenerate",
  STRENGTH: "strengthRegenerate",
  ATTACK_STRATEGY: "attackRegenerate",
  DEFENSE_STRATEGY: "defenseRegenerate",
} as const;
const CATEGORY_BLOCK: Record<RegenerableCategory, string> = {
  LEGAL_ISSUE: "[LEGAL_ISSUES]",
  WEAKNESS: "[WEAKNESSES]",
  STRENGTH: "[STRENGTHS]",
  ATTACK_STRATEGY: "[ATTACK_STRATEGY]",
  DEFENSE_STRATEGY: "[DEFENSE_STRATEGY]",
};

// Mirrors CaseStrategySvc.generateFromDocuments — same prompt->parse->replace-AI-rows shape,
// a different prompt/parser/table (CaseFinding instead of ProcedureItem).
export default class CaseFindingAiSvc {
  /**
   * Called on every Terminal load (CaseSnapshotSvc.get) with the case row it already has. A case
   * whose findings predate FINDINGS_FORMAT_VERSION gets one findings-only regeneration queued
   * (AiGenerationQueue kind "caseFinding") — the automatic refresh only re-runs findings when the
   * documents change, and there's no manual refresh any more. Claims the "caseFinding" lock
   * before enqueueing, so repeated loads queue it once and the panels see it running straight
   * away. Skipped when current, with no READY documents, or after a failure in the last hour.
   * Never throws — a Terminal load must not fail over this.
   */
  static async scheduleIfOutdated(caseRecord: { id: string; userId: string; findingsFormatVersion: number | null }): Promise<void> {
    if ((caseRecord.findingsFormatVersion ?? 1) >= FINDINGS_FORMAT_VERSION) return;
    const caseId = caseRecord.id;
    try {
      await CaseAccess.assertCanEdit(caseId, caseRecord.userId);
      if (!(await ConsentSvc.mayRunAi(caseRecord.userId))) return;
      const docs = await DocumentRepo.listAllByCase(caseId);
      if (!docs.some((d) => d.ragStatus === "READY")) return;
      const refresh = await AiGenerationJobRepo.findBySubjectAndKind(caseId, "caseRefresh");
      if (refresh?.status === "IN_PROGRESS" && !isJobStale(refresh)) return;
      const progress = refresh?.refreshProgress as unknown as RefreshProgress | undefined;
      if (progress?.inputKey === refreshCorpus(docs).inputKey && progress.steps.findings) return;
      try {
        const tenantCode = await CaseAccess.resolveTenantCode(caseId);
        // KR repairs use caseRefresh's persisted per-step eligibility or a lawyer's explicit retry.
        if (tenantCode === "KR") return;
        getCaseFindingPromptBuilder(tenantCode);
      } catch (err) {
        if (err instanceof HttpError && err.statusCode === 501) return;
        throw err;
      }
      const job = await AiGenerationJobRepo.findBySubjectAndKind(caseId, "caseFinding");
      if (job?.status === "FAILED" && job.finishedAt && Date.now() - job.finishedAt.getTime() < OUTDATED_RETRY_AFTER_MS) return;
      try {
        await AiGenerationLockSvc.begin(caseId, "caseFinding");
      } catch (err) {
        if (err instanceof HttpError && err.statusCode === 409) return; // already running
        throw err;
      }
      // Dynamic import — ai-generation.queue.ts imports this service for its RUNNERS table.
      const AiGenerationQueue = (await import("../queues/ai-generation.queue")).default;
      AiGenerationQueue.enqueue({ kind: "caseFinding", caseId, userId: caseRecord.userId });
      logger.info("Case findings: outdated format, regeneration queued", {
        caseId,
        from: caseRecord.findingsFormatVersion,
        to: FINDINGS_FORMAT_VERSION,
      });
    } catch (err) {
      logger.warn("Case findings: couldn't queue an outdated-format regeneration", { err, caseId });
    }
  }

  /** Run by AiGenerationQueue's worker after scheduleIfOutdated claimed the job row. */
  static async runQueued(caseId: string): Promise<void> {
    await AiGenerationLockSvc.finishWith(caseId, "caseFinding", () => CaseFindingAiSvc.generateFromDocumentsInner(caseId));
  }

  static async generateFromDocuments(caseId: string, userId?: string, opts: { requireComplete?: boolean } = {}) {
    if (userId) await CaseAccess.assertCanEdit(caseId, userId);
    return AiGenerationLockSvc.run(caseId, "caseFinding", () => CaseFindingAiSvc.generateFromDocumentsInner(caseId, undefined, opts.requireComplete));
  }

  /**
   * One findings panel's "Regenerate": claims that panel's lock before the job is queued, so a
   * double click or a second viewer gets a 409 straight away. Refused while the whole findings
   * batch is regenerating (caseFinding, or the caseRefresh that runs it) — both replace AI rows,
   * and that run is about to rewrite this panel anyway.
   */
  static async beginCategory(caseId: string, userId: string, category: RegenerableCategory): Promise<void> {
    await CaseAccess.assertCanEdit(caseId, userId);
    const [findings, refresh] = await Promise.all([
      AiGenerationLockSvc.getStatus(caseId, "caseFinding"),
      AiGenerationLockSvc.getStatus(caseId, "caseRefresh"),
    ]);
    if (findings?.status === "IN_PROGRESS" || refresh?.status === "IN_PROGRESS") {
      throw new HttpError("The case's findings are already updating", 409);
    }
    await AiGenerationLockSvc.begin(caseId, CATEGORY_REGENERATE_KIND[category]);
  }

  /**
   * Law & Precedent's own "Regenerate": new authority suggestions for the Legal Issues as they
   * are, the lawyer's edits included, instead of redoing the issues first (Legal Issues has its
   * own Regenerate for that). Claims its lock before the job is queued, like beginCategory, and is
   * refused while anything is rewriting the issues the authorities are pinned to. Refused (422) on
   * a site whose Law & Precedent has no AI suggestions (KR).
   */
  static async beginLawPrecedent(caseId: string, userId: string): Promise<void> {
    await CaseAccess.assertCanEdit(caseId, userId);
    if (!CaseAuthorityAiSvc.suggestsFor(await CaseAccess.resolveTenantCode(caseId))) {
      throw new HttpError("Law & Precedent has no AI suggestions on this site", 422, "LAW_PRECEDENT_UNSUPPORTED");
    }
    const [findings, refresh, legalIssues] = await Promise.all([
      AiGenerationLockSvc.getStatus(caseId, "caseFinding"),
      AiGenerationLockSvc.getStatus(caseId, "caseRefresh"),
      AiGenerationLockSvc.getStatus(caseId, "legalIssueRegenerate"),
    ]);
    if ([findings, refresh, legalIssues].some((job) => job?.status === "IN_PROGRESS" && !isJobStale(job))) {
      throw new HttpError("The case's legal issues are already updating", 409);
    }
    await AiGenerationLockSvc.begin(caseId, "lawPrecedentRegenerate");
  }

  /** Run by AiGenerationQueue's worker after beginLawPrecedent claimed the lock. */
  static async runQueuedLawPrecedent(caseId: string, userId?: string): Promise<void> {
    await AiGenerationLockSvc.finishWith(caseId, "lawPrecedentRegenerate", () =>
      CaseChangeRun.regenerate(
        caseId,
        userId ?? null,
        "lawPrecedent",
        () => CaseChangeReads.lawPrecedent(caseId),
        () => CaseFindingAiSvc.regenerateLawPrecedentInner(caseId),
        (before, after) => diffLawPrecedent(before, after),
      ),
    );
  }

  /** The suggestion run itself. With no Legal Issues yet there is nothing to pin an authority to,
   * so those are drafted first (which also suggests the authorities). A run that reads no usable
   * answer fails the job, so the pane says it couldn't regenerate rather than "nothing changed". */
  private static async regenerateLawPrecedentInner(caseId: string): Promise<void> {
    if ((await CaseFindingRepo.list(caseId, "LEGAL_ISSUE")).length === 0) {
      await CaseFindingAiSvc.generateFromDocumentsInner(caseId, "LEGAL_ISSUE");
      return;
    }
    const outcome = await CaseAuthorityAiSvc.suggestForGrounds(caseId, { force: true });
    logger.info("Law & Precedent regenerated on its own", { caseId, outcome });
    if (outcome === "noUsableReply" || outcome === "failed") {
      throw new HttpError("Chat Wonder returned no usable authorities", 502);
    }
  }

  /** Run by AiGenerationQueue's worker after beginCategory claimed the lock. */
  static async runQueuedCategory(caseId: string, category: RegenerableCategory, userId?: string): Promise<void> {
    // The "What changed" modal then describes this panel's run (CaseChangeRun).
    await AiGenerationLockSvc.finishWith(caseId, CATEGORY_REGENERATE_KIND[category], () =>
      CaseChangeRun.regenerate(
        caseId,
        userId ?? null,
        "findings",
        () => CaseFindingRepo.list(caseId),
        () => CaseFindingAiSvc.generateFromDocumentsInner(caseId, category),
        (before, after) => diffFindings(before, after, category),
        // Legal Issues' Regenerate also redoes Law & Precedent, so the summary names its authorities too.
        category === "LEGAL_ISSUE"
          ? { pane: "lawPrecedent", read: () => CaseChangeReads.lawPrecedent(caseId), diff: diffLawPrecedent }
          : undefined,
      ),
    );
  }

  /** With `only`, asks for that one category, Jev-checks it and replaces just its AI rows — the
   * other panels and the case's findings format stamp are left alone. */
  private static async generateFromDocumentsInner(caseId: string, only?: RegenerableCategory, requireComplete?: boolean) {
    const tenantCode = await CaseAccess.resolveTenantCode(caseId);
    const ukJurisdiction = tenantCode === "UK" ? await CaseAccess.resolveUkJurisdiction(caseId) : null;
    const clientSide = await CaseAccess.resolveClientSide(caseId);
    const docs = await DocumentRepo.listAllByCase(caseId);
    const ready = docs.filter((d) => d.ragStatus === "READY").map((d) => ({ id: d.id, name: d.name }));
    if (ready.length < 1) return CaseFindingRepo.list(caseId);

    const buildCaseFindingPrompt = getCaseFindingPromptBuilder(tenantCode);
    const pack = await buildFactExcerptPack(ready);
    // Same prompt and block layout (the parser expects all five), with the other blocks left empty.
    const focus = only
      ? `

## THIS RUN
Only the ${CATEGORY_BLOCK[only]} block is needed this time. Fill it as above and reply with the other four blocks as empty arrays.`
      : "";
    const replyLanguage = await krCaseAnalysisLanguage(caseId, tenantCode);
    const prompt = `${buildCaseFindingPrompt(ready, ukJurisdiction, clientSide, replyLanguage)}${focus}

${wrapExtractedText("Use only these excerpts and the attached case documents.", pack.text)}
`;

    // Streamed, not one blocking REST call: on a large bundle (20+ documents) the reply takes longer
    // than callChatWonderRest's 90s limit, which sits just under Cloudflare's ~100s edge timeout
    // in front of Chat Wonder — the run failed and the case kept its old findings. Same fix as
    // CaseReconstructionSvc's narrative and RedTeamSvc.generate.
    const grounding = { caseDocumentIds: ready.map((d) => d.id), caseDocumentChunkIds: pack.chunkIds, inlineFullText: PANE_FULL_TEXT_INLINE };
    // One trace run for both attempts: a retry on a fresh session adds to the same entry in the AI Reasoning pane.
    const trace = newTraceRun("caseFindings", caseId);
    const result = await streamPaneTurn(prompt, { grounding, tenantCode, replyLanguage }, { skipLegalVerify: true, trace });

    const text = String(result.content || "");
    const { findings: parsed, problems: allProblems } = readCaseFindings(text);
    // A panel's run only asked for its own block; the others may be left out.
    const problems = only ? allProblems.filter((p) => p.category === only) : allProblems;
    logger.info("Chat Wonder case finding reply", {
      caseId,
      readyCount: ready.length,
      chunkCount: pack.chunkIds.length,
      factChunkCount: pack.factCount,
      replyChars: text.length,
      findingCount: parsed?.length ?? null,
      // Why a category couldn't be read: no block, not a JSON array, or rows without a usable
      // label (with the first row's field names). Structure only, never the case's text.
      ...(problems.length && { unreadable: problems }),
    });

    // A block the model wrote but that can't be read is not "nothing found": replacing the panel's
    // rows with nothing would empty it with no error (seen on Legal Issues, Dec 30).
    if (only && problems.length) throw new HttpError("Chat Wonder returned no usable findings", 502);
    if (!parsed) {
      // A panel's Regenerate must report the failure; the background run just stays outdated (below).
      if (only) throw new HttpError("Chat Wonder returned no usable findings", 502);
      if (requireComplete) throw new HttpError("Chat Wonder returned no usable findings", 502, "REFRESH_INVALID_OUTPUT");
      return CaseFindingRepo.list(caseId);
    }
    const batch = only ? parsed.filter((p) => p.category === only) : parsed;
    // Jev re-rates the categories it has a check for (see finding-jev.service.ts).
    const rows = await FindingJevSvc.verifyParsed(caseId, batch);
    logger.info("Case findings verified", { caseId, only: only ?? null, jevChecked: rows.filter((r) => r.jev !== undefined).length });
    await assertCaseRefreshCurrent(caseId);
    if (only) {
      const saved = await CaseFindingRepo.replaceAiFindings(caseId, rows, only);
      // Law & Precedent's authorities are pinned to the legal issues, so they follow them. The
      // Legal Issues pane's own Regenerate is a request for new output, so it always redoes them.
      if (only === "LEGAL_ISSUE") await CaseAuthorityAiSvc.suggestForGrounds(caseId, { force: true });
      return saved;
    }
    if (problems.length) {
      // Keep each unreadable category's saved rows and replace only the categories that were read.
      // The case stays outdated, so the next load (after OUTDATED_RETRY_AFTER_MS) tries again.
      const unreadable = new Set(problems.map((p) => p.category));
      for (const category of Object.values(FindingCategory)) {
        if (unreadable.has(category)) continue;
        await CaseFindingRepo.replaceAiFindings(caseId, rows.filter((r) => r.category === category), category);
      }
      if (!caseRefreshInputs.getStore()) await CaseAuthorityAiSvc.suggestForGrounds(caseId);
      return CaseFindingRepo.list(caseId);
    }
    const saved = await CaseFindingRepo.replaceAiFindings(caseId, rows);
    // Only a parsed, saved batch counts as current — an unparseable reply leaves the case outdated
    // so the next load (after OUTDATED_RETRY_AFTER_MS) tries again.
    await CaseRepo.setFindingsFormatVersion(caseId, FINDINGS_FORMAT_VERSION);
    // Never throws, so a failed suggestion run leaves the findings saved and current. Inside a case
    // refresh it is its own step (lawPrecedent), so the steps that wait on the findings don't also
    // wait on this second model call.
    if (!caseRefreshInputs.getStore()) await CaseAuthorityAiSvc.suggestForGrounds(caseId);
    return saved;
  }
}

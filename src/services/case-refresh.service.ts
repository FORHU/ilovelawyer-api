import { randomUUID } from "node:crypto";
import CaseAccess from "../utils/case-access";
import CaseRepo from "../repositories/case.repository";
import DocumentRepo from "../repositories/document.repository";
import DocumentExtractionQueue from "../queues/document-extraction.queue";
import EvidenceIntelligenceSvc from "./evidence-intelligence.service";
import CaseStrategySvc from "./case-strategy.service";
import CaseFindingAiSvc from "./case-finding-ai.service";
import CaseOutlookAiSvc from "./case-outlook-ai.service";
import CaseMindMapSvc from "./case-mind-map.service";
import CaseTimelineSvc from "./case-timeline.service";
import DamagesExtractSvc from "./damages-extract.service";
import OrganizationRepo from "../repositories/organization.repository";
import AiGenerationLockSvc from "./ai-generation-lock.service";
import RedTeamSvc from "./red-team.service";
import AudioOverviewSvc from "./audio-overview.service";
import WitnessExtractSvc from "./witness-extract.service";
import WitnessScoringSvc from "./witness-scoring.service";
import CaseTheorySvc from "./case-theory.service";
import CaseReconstructionSvc from "./case-reconstruction.service";
import CaseChangeRun from "./case-change-run.service";
import CaseFindingRepo from "../repositories/case-finding.repository";
import CaseOutlookRepo from "../repositories/case-outlook.repository";
import CaseReconstructionRepo from "../repositories/case-reconstruction.repository";
import RedTeamRepo from "../repositories/red-team.repository";
import AiGenerationJobRepo from "../repositories/ai-generation-job.repository";
import CaseChangeReads from "./case-change-reads";
import CaseRefreshAttempt, { missingInput } from "./case-refresh-attempt";
import { caseRefreshInputs } from "./case-refresh-write";
import CaseAuthorityAiSvc from "./case-authority-ai.service";
import {
    audioOverviewDelta, diffDamages, diffFindings, diffLawPrecedent, diffMindMap, diffOutlook,
    diffReconstruction, diffRedTeam, diffStrategy, diffTheory, diffWitnesses,
} from "../utils/case-change-delta";
import MissingEvidenceAiSvc from "./missing-evidence-ai.service";
import HttpError from "../utils/http-error";
import { RefreshProgress, RefreshStepOutcome } from "../types/case-refresh";
import { incomplete, nextRefreshAt, prepareRefreshProgress, refreshCorpus, refreshStepKey } from "../utils/case-refresh-progress";
import CaseManualEditRepo from "../repositories/case-manual-edit.repository";
import { PANE_REGENERATE_KINDS } from "../constants/ai-generation-kinds";
import { krCaseAnalysisLanguage } from "../utils/case-analysis-language";
import { createHash } from "node:crypto";
import { isJobStale } from "../utils/ai-generation-lock.utils";
import logger from "../utils/logger";

/** Mirrored in ilovelawyer-app's lib/terminal/case-refresh-stage.ts. */
/** How far wave 1's first grounded call (the strategy) starts ahead of the rest: long enough for
 * OpenAI to cache the prompt opening they share, short beside the wave's minutes. */
const WAVE_LEAD_MS = 1_000;

export const CASE_REFRESH_STAGE = { wave2: "wave2", wave3: "wave3" } as const;

export default class CaseRefreshSvc {
    static async beginQueued(caseId: string, userId: string): Promise<void> {
        await CaseAccess.assertCanEdit(caseId, userId);
        await AiGenerationLockSvc.assertNoPaneRunning(caseId);
        await AiGenerationLockSvc.begin(caseId, "caseRefresh");
    }

    static async automaticEligibility(
        caseId: string, docs: Awaited<ReturnType<typeof DocumentRepo.listAllByCase>>, previousFingerprint: string | null,
    ) {
        const row = await AiGenerationLockSvc.getStatus(caseId, "caseRefresh");
        const saved = row?.refreshProgress as unknown as RefreshProgress | null;
        return { nextAt: nextRefreshAt(prepareRefreshProgress(saved, refreshCorpus(docs), previousFingerprint)), row };
    }

    /** The lawyer's edits and every pane's own Regenerate, as one hash: what the steps that read
     * other panes depend on besides the documents. */
    static async editsStamp(caseId: string): Promise<string> {
        const [edits, jobs] = await Promise.all([
            CaseManualEditRepo.listForStamp(caseId),
            AiGenerationJobRepo.listBySubjectAndKinds(caseId, PANE_REGENERATE_KINDS),
        ]);
        const paneRuns = jobs.map((j) => [j.kind, j.status, j.finishedAt?.toISOString() ?? null]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
        return createHash("sha256").update(JSON.stringify([edits, paneRuns])).digest("hex");
    }

    /** The case settings every step's output depends on: tenant, UK jurisdiction, reply language. */
    private static async caseKey(caseId: string): Promise<string> {
        const tenantCode = await CaseAccess.resolveTenantCode(caseId);
        const [ukJurisdiction, language] = await Promise.all([
            tenantCode === "UK" ? CaseAccess.resolveUkJurisdiction(caseId) : null,
            krCaseAnalysisLanguage(caseId, tenantCode),
        ]);
        return JSON.stringify([tenantCode, ukJurisdiction ?? null, language ?? null]);
    }

    /** A duplicate delivery cannot claim a live worker or a different manual refresh's lock.
     * `full` (the lawyer asked to rerun everything) reruns every step and re-reads every
     * document's damages; otherwise a step whose input is unchanged is skipped. */
    static async runQueued(
        caseId: string, userId: string, reason: "manual" | "post-extraction" = "manual", queuedAt?: string, full = false,
    ): Promise<void> {
        const row = await AiGenerationLockSvc.getStatus(caseId, "caseRefresh");
        if (!row || row.status !== "IN_PROGRESS" || (queuedAt && row.startedAt.toISOString() !== queuedAt)) return;
        if (row.heartbeatAt && !isJobStale(row)) return;
        const workerId = randomUUID();
        if (!(await AiGenerationJobRepo.claimRefresh(caseId, workerId, { startedAt: row.startedAt, heartbeatAt: row.heartbeatAt }))) return;
        const saved = row.refreshProgress as unknown as RefreshProgress | null;
        await AiGenerationLockSvc.finishWith(caseId, "caseRefresh", () =>
            CaseRefreshSvc.refreshInner(caseId, userId, reason, workerId, row.startedAt.toISOString(), saved, full), workerId,
        );
    }

    private static async refreshInner(
        caseId: string, userId: string, reason: "manual" | "post-extraction", workerId: string,
        startedAt: string, saved: RefreshProgress | null, full: boolean,
    ) {
        if (!(await CaseRepo.exists(caseId))) return;
        await CaseAccess.assertCanEdit(caseId, userId);
        const docs = await DocumentRepo.listAllByCase(caseId);
        const corpus = refreshCorpus(docs);
        return caseRefreshInputs.run({ caseId, workerId, corpus }, () =>
            CaseRefreshSvc.refresh(caseId, userId, reason, workerId, startedAt, saved, docs, corpus, full),
        );
    }

    private static async refresh(
        caseId: string, userId: string, reason: "manual" | "post-extraction", workerId: string,
        startedAt: string, saved: RefreshProgress | null, docs: Awaited<ReturnType<typeof DocumentRepo.listAllByCase>>,
        corpus: ReturnType<typeof refreshCorpus>, full: boolean,
    ) {
        const previousFingerprint = await CaseRepo.getReadySetFingerprint(caseId);
        const progress = prepareRefreshProgress(saved, corpus, previousFingerprint);
        const resumed = progress.startedAt === startedAt;
        let rereadDamages = false;
        if (reason === "post-extraction" && nextRefreshAt(progress) > Date.now()) return;
        if (reason === "manual" && !resumed) {
            const priorSteps = Object.entries(progress.steps);
            const repair = progress.mode === "full" && saved && saved.inputKey === corpus.inputKey &&
                (saved.settled === false || Object.values(saved.steps).some((state) => incomplete(state.outcome)));
            progress.steps = repair ? Object.fromEntries(priorSteps.filter(([, state]) => !incomplete(state.outcome))) : {};
            progress.mode = "full";
            // Every document's damages are read again only when the lawyer asks for a full rerun:
            // otherwise only documents not yet read are (Legal Terminal plan, change 8).
            rereadDamages = !repair && full;
        }
        progress.startedAt = startedAt;
        progress.settled = false;
        // Each step is keyed by what it reads (refreshStepKey), so one whose input is the same as
        // when it last finished is skipped as unchanged. The edits key is reused while nothing
        // was edited or regenerated since the last refresh ended (RefreshProgress.edits).
        // If those can't be read, nothing is skipped or keyed this time: a step rerun costs a
        // call, a step wrongly skipped leaves its pane stale.
        const keyed = await Promise.all([CaseRefreshSvc.caseKey(caseId), CaseRefreshSvc.editsStamp(caseId)])
            .catch((err) => void logger.warn("Refresh analysis: could not key the steps, running them all", { err, caseId }));
        const editsKey = keyed && (progress.edits && progress.edits.end === keyed[1] ? progress.edits.used : keyed[1]);
        const stepContext = keyed && editsKey ? { inputKey: corpus.inputKey, mapKey: corpus.mapKey, caseKey: keyed[0], editsKey } : undefined;
        const attempt = new CaseRefreshAttempt(caseId, workerId, progress, stepContext && {
            keyFor: (step) => refreshStepKey(step, stepContext, progress),
            skipUnchanged: !full,
        });
        await attempt.persist();

        const pending = docs.filter((d) => d.ragStatus === "PENDING" || d.ragStatus === "FAILED");
        if (reason === "manual" && !resumed && pending.length) DocumentExtractionQueue.enqueueMany(pending.map((d) => d.id));

        const ready = docs.some((d) => d.ragStatus === "READY");
        const documentUnavailable: RefreshStepOutcome = docs.some((d) => d.ragStatus === "PENDING")
            ? { status: "skipped", reason: "documents_pending", retryable: false }
            : docs.length ? { status: "failed", reason: "documents_failed", retryable: false } : missingInput;
        const withDocuments = (fn: () => Promise<RefreshStepOutcome | void>) =>
            async () => ready ? fn() : documentUnavailable;
        const changes = new CaseChangeRun(caseId);
        await Promise.all([
            changes.capture("witnesses", () => CaseChangeReads.witnesses(caseId)),
            changes.capture("damages", () => CaseChangeReads.damages(caseId)),
        ]);

        // Wave 1 reads the documents. Events are independent from the narrative.
        await attempt.wave([
            ["contradictions", async () => {
                if (!ready && docs.length) return documentUnavailable;
                await changes.track("contradictions", async () => {
                    const { delta } = await EvidenceIntelligenceSvc.scanContradictions(caseId, userId);
                    changes.record("contradictions", delta);
                });
            }],
            ["strategy", withDocuments(async () => {
                await changes.compare(
                    "strategy", () => CaseChangeReads.strategy(caseId),
                    () => CaseStrategySvc.generateFromDocuments(caseId, userId, { requireComplete: true }), diffStrategy,
                );
            })],
            ["findings", withDocuments(async () => {
                await changes.compare(
                    "findings", () => CaseFindingRepo.list(caseId),
                    () => CaseFindingAiSvc.generateFromDocuments(caseId, userId, { requireComplete: true }),
                    (before, after) => diffFindings(before, after),
                );
            })],
            ["witnessExtraction", withDocuments(async () => {
                const result = await changes.track("witnesses", () => WitnessExtractSvc.extractAllPending(caseId, userId, { continueInRefresh: true }));
                if (result.hasMore) return { status: "skipped", reason: "batch_pending", retryable: true };
                if (!result.batches) return { status: "skipped", reason: "no_pending_documents" };
            })],
            ["damagesExtraction", withDocuments(async () => {
                const result = await changes.track("damages", () => DamagesExtractSvc.extractAllPending(caseId, userId, { rereadAll: rereadDamages, continueInRefresh: true }));
                if (result.hasMore) return { status: "skipped", reason: "batch_pending", retryable: true };
                if (!result.batches) return { status: "skipped", reason: "no_pending_documents" };
            })],
            ["reconstruction", withDocuments(async () => {
                const { outcome } = await changes.compare(
                    "reconstruction", () => CaseReconstructionRepo.get(caseId),
                    async () => ({ outcome: await CaseReconstructionSvc.autoRegenerate(caseId, userId) }),
                    (before, after, result) => diffReconstruction(before, after, result.outcome),
                );
                if (outcome === "skipped-edited") return { status: "skipped", reason: "preserved_edits" };
            })],
            ["reconstructionEvents", withDocuments(async () => { await CaseReconstructionSvc.generateEvents(caseId, userId); })],
            ["missingEvidence", withDocuments(async () => { await MissingEvidenceAiSvc.generateFromDocuments(caseId, userId, { requireComplete: true }); })],
        ], { lead: "strategy", leadMs: WAVE_LEAD_MS });

        void AiGenerationLockSvc.setStage(caseId, "caseRefresh", CASE_REFRESH_STAGE.wave2, workerId);
        await attempt.wave([
            ["reconstructionScenes", withDocuments(async () => {
                if ((await CaseReconstructionSvc.autoGenerateScenes(caseId, userId)).skipped) return missingInput;
            })],
            ["outlook", withDocuments(async () => {
                await changes.compare(
                    "outlook", () => CaseOutlookRepo.latest(caseId),
                    () => CaseOutlookAiSvc.generateFromDocuments(caseId, userId, { requireComplete: true }), diffOutlook,
                );
            })],
            ["damagesRating", async () => {
                const result = await changes.track("damages", () => DamagesExtractSvc.refreshStep(caseId));
                if (!result.heads) return missingInput;
            }],
            ["witnessScoring", async () => {
                const result = await changes.track("witnesses", () => WitnessScoringSvc.scoreFromDocuments(caseId, userId));
                if (result.skipped) return missingInput;
            }],
            ["theory", withDocuments(async () => {
                const result = await changes.compare(
                    "theory", () => CaseChangeReads.theory(caseId),
                    () => CaseTheorySvc.refreshAiDraft(caseId, userId),
                    (before, after, { skipped }) => skipped ? { status: "skipped" } : diffTheory(before, after),
                );
                if (result.skipped) return missingInput;
            })],
            ["lawPrecedent", withDocuments(async () => {
                const outcome = await changes.compare(
                    "lawPrecedent", () => CaseChangeReads.lawPrecedent(caseId),
                    () => CaseAuthorityAiSvc.suggestForGrounds(caseId),
                    (before, after, result) => result === "saved" ? diffLawPrecedent(before, after) : { status: "skipped" },
                );
                switch (outcome) {
                    case "unsupported":
                    case "noIssues": return missingInput;
                    case "unchanged": return { status: "skipped", reason: "unchanged" };
                }
                // A failed or unusable suggestion run leaves the pane as it was, as it did when this
                // ran inside the findings step: no retry of the whole step for it.
            })],
            ["mindMap", async () => {
                const result = await changes.compare(
                    "mindMap", () => CaseChangeReads.mindMap(caseId),
                    () => CaseMindMapSvc.generateFromDocuments(caseId, userId, progress.mode === "full" ? "refresh" : "auto"),
                    (before, after, result) => diffMindMap(before, after, result.skipped === "userChanges"),
                );
                switch (result.skipped) {
                    case "noDocuments": return missingInput;
                    case "disabled": return { status: "skipped", reason: "disabled" };
                    case "unchanged": return { status: "skipped", reason: "unchanged" };
                    case "userChanges": return { status: "skipped", reason: "preserved_edits" };
                    case "changedWhileBuilding": return { status: "skipped", reason: "busy", retryable: true };
                    case "unusableReply":
                    case "noCitedPoints": return { status: "failed", reason: "invalid_output", retryable: true };
                }
            }],
        ]);
        await Promise.all([
            changes.settle("witnesses", () => CaseChangeReads.witnesses(caseId), diffWitnesses),
            changes.settle("damages", () => CaseChangeReads.damages(caseId), diffDamages),
        ]);

        void AiGenerationLockSvc.setStage(caseId, "caseRefresh", CASE_REFRESH_STAGE.wave3, workerId);
        await attempt.wave([
            ["redTeam", withDocuments(async () => {
                const result = await changes.compare(
                    "redTeam", () => RedTeamRepo.get(caseId),
                    () => RedTeamSvc.generateFromDocuments(caseId, userId),
                    (before, after, { skipped }) => skipped ? { status: "skipped" } : diffRedTeam(before, after),
                );
                if (result.skipped) return missingInput;
            })],
            ["audioOverview", withDocuments(async () => {
                const result = await changes.track("audioOverview", async () => {
                    const result = await AudioOverviewSvc.generateForCase(caseId, userId);
                    changes.record("audioOverview", audioOverviewDelta(result.skipped ? null : result.id));
                    return result;
                });
                if (result.skipped) return missingInput;
            })],
        ]);

        const stampAtEnd = stepContext ? await CaseRefreshSvc.editsStamp(caseId).catch(() => undefined) : undefined;
        if (stepContext && stampAtEnd) progress.edits = { used: stepContext.editsKey, end: stampAtEnd };
        else delete progress.edits;
        const result = attempt.result();
        const lastRefreshedAt = await CaseRepo.getLastRefreshedAt(caseId);
        const stillCurrent = await AiGenerationJobRepo.completeRefresh(
            caseId, workerId, result.outcome, corpus, progress, result.complete && progress.mode === "full" && !pending.length,
        );
        if (!stillCurrent) throw new HttpError("Case documents changed during the refresh.", 409, "CASE_REFRESH_SUPERSEDED");
        await CaseTimelineSvc.removeChatCopiedEvents(caseId)
            .catch((err) => logger.warn("Refresh analysis: chat-copied timeline cleanup failed", { err, caseId }));
        const summary = await changes.save({ reason, actorId: userId, documents: docs, refreshOutcome: result.outcome, lastRefreshedAt });
        await OrganizationRepo.writeAudit({
            caseId,
            actorId: userId,
            action: "case.refresh",
            payload: {
                pendingDocs: pending.length,
                reason,
                ...(summary ? { changeSummaryId: summary.id, totalChanges: summary.totalChanges } : {}),
            },
        });
        if (result.failed) throw new HttpError("The refresh produced no usable analysis.", 502, "CASE_REFRESH_ALL_FAILED");
        logger.info("Refresh analysis: completed", { caseId, userId, reason, partial: result.outcome.partial });
    }
}

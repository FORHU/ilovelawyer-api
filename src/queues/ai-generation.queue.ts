import CaseRefreshSvc from "../services/case-refresh.service";
import { randomUUID } from "node:crypto";
import { runLawyerTierAction } from "../lib/lawyer-tier-action";
import { getRequestContext } from "../lib/request-context";
import { asTenantCode, type TenantCode } from "../types/tenant-code";
import RedTeamSvc from "../services/red-team.service";
import WitnessScoringSvc from "../services/witness-scoring.service";
import WitnessExtractSvc from "../services/witness-extract.service";
import DamagesExtractSvc from "../services/damages-extract.service";
import ClaimExtractSvc from "../services/claim-extract.service";
import CitationGroundSvc from "../services/citation-ground.service";
import MissingEvidenceAiSvc from "../services/missing-evidence-ai.service";
import CrossExaminationSvc from "../services/cross-examination.service";
import CaseFindingAiSvc from "../services/case-finding-ai.service";
import CaseOutlookAiSvc from "../services/case-outlook-ai.service";
import AudioOverviewSvc from "../services/audio-overview.service";
import EvidenceIntelligenceSvc from "../services/evidence-intelligence.service";
import CaseReconstructionSvc from "../services/case-reconstruction.service";
import CaseTheorySvc from "../services/case-theory.service";
import TheoryDiffSvc from "../services/theory-diff.service";
import CaseTimelineSvc from "../services/case-timeline.service";
import CaseMindMapSvc from "../services/case-mind-map.service";
import CaseStrategySvc from "../services/case-strategy.service";
import ClientOverviewSvc from "../services/client-overview.service";
import ClientIntakeSvc from "../services/client-intake.service";
import ClientIntakeTranslationSvc from "../services/client-intake-translation.service";
import TraceTranslationSvc from "../services/trace-translation.service";
import CaseContentTranslationSvc from "../services/case-content-translation.service";
import ConsentSvc from "../services/consent.service";
import { sendMessage, receiveMessages, deleteMessage, changeMessageVisibility, withVisibilityHeartbeat } from "../lib/sqs";
import { AI_GENERATION_QUEUE_URL } from "../config";
import logger from "../utils/logger";
import { currentAppLanguage, parseAppLanguage, runWithAppLanguage } from "../context/app-language";

export type QueuedAiGenerationKind =
  | "caseRefresh"
  | "redTeam"
  | "caseReconstruction"
  | "caseTheoryPropose"
  | "theoryDiff"
  | "caseReconstructionScenes"
  | "caseReconstructionEvents"
  | "casePostExtraction"
  | "timelineGenerate"
  | "caseStrategyRefresh"
  | "witnessScoring"
  | "witnessExtract"
  | "damagesExtract"
  | "damagesExtractPropose"
  | "claimExtract"
  | "citationGrounds"
  | "caseFinding"
  | "weaknessRegenerate"
  | "strengthRegenerate"
  | "legalIssueRegenerate"
  | "attackRegenerate"
  | "defenseRegenerate"
  | "lawPrecedentRegenerate"
  | "caseOutlookGenerate"
  | "witnessRefresh"
  | "damagesRefresh"
  | "audioOverviewGenerate"
  | "contradictions"
  | "caseMindMapGenerate"
  | "caseMindMapResync"
  | "missingEvidence"
  | "crossExamination"
  | "clientOverview"
  | "clientIntake"
  | "clientIntakeTranslation"
  | "traceTranslation"
  | "caseContentTranslation";

export interface QueuedAiGenerationJob {
  /** Only set by lawyer-facing Generate actions. Old messages and automatic jobs inherit routing. */
  lawyerActionId?: string;
  tenantCode?: TenantCode;
  sharedOutlookWorkspace?: { organizationId: string | null; tenantCode: TenantCode };
  citationGroundsStartedAt?: string;
  intakeStartedAt?: string;
  kind: QueuedAiGenerationKind;
  caseId: string;
  userId: string;
  /** Associates a manual refresh delivery with the lock that queued it. */
  caseRefreshStartedAt?: string;
  /** caseRefresh only: the lawyer asked to rerun every step, unchanged ones included. */
  caseRefreshFull?: boolean;
  // theoryDiff only — which pair to diff. Every other kind ignores these.
  theoryAId?: string;
  theoryBId?: string;
  // crossExamination only — the witness to prepare for.
  witnessId?: string;
  // traceTranslation only — the run whose steps to translate, and the start time of the lock that queued it.
  turnId?: string;
  traceTranslationStartedAt?: string;
  // caseContentTranslation only — the start time of the lock that queued it.
  contentTranslationStartedAt?: string;
  // The app language chosen ("en" | "ko" | "tl") in the request that queued the job, when it sent one. The
  // worker runs the job in it, so a KR pane written by a lawyer's Regenerate follows the app (#963).
  // clientIntakeTranslation, traceTranslation and caseContentTranslation: the language translated into.
  language?: string;
  // clientIntake only — the run reads a new story (or a fix to it), so the client is told when it is done.
  storyRead?: boolean;
}

// Each of caseRefresh/redTeam/caseReconstruction/caseTheoryPropose/theoryDiff/
// caseReconstructionScenes' controller endpoint already ran
// CaseAccess.assertCanEdit + AiGenerationLockSvc.begin synchronously (see each service's
// beginQueued) before enqueueing here — runQueued just does the actual work and closes out the
// lock via AiGenerationLockSvc.finishWith.
//
// casePostExtraction is different: it's the auto-refresh trigger itself
// (queues/case-post-extraction.ts), not a job whose lock was already claimed by a controller —
// its own runner decides whether a refresh is actually warranted (pending docs / unchanged READY
// set / already in progress) and claims AiGenerationLockSvc.begin("caseRefresh") itself once it
// is. Routed through a dynamic import rather than a top-level one: case-post-extraction.ts needs
// to call AiGenerationQueue.enqueue (to durably schedule/reschedule itself via SQS — see
// scheduleCasePostExtraction), which would make this a circular top-level import if this file
// also statically imported case-post-extraction.ts. The dynamic import only resolves once a
// message is actually being processed, well after both modules have finished loading, so the
// cycle never matters at module-init time.
const RUNNERS: Record<QueuedAiGenerationKind, (job: QueuedAiGenerationJob) => Promise<unknown>> = {
  caseRefresh: (job) => CaseRefreshSvc.runQueued(job.caseId, job.userId, "manual", job.caseRefreshStartedAt, job.caseRefreshFull === true),
  redTeam: (job) => RedTeamSvc.runQueued(job.caseId, job.userId),
  caseReconstruction: (job) => CaseReconstructionSvc.runQueued(job.caseId, job.userId),
  caseTheoryPropose: (job) => CaseTheorySvc.runQueuedPropose(job.caseId, job.userId),
  theoryDiff: (job) => TheoryDiffSvc.runQueuedDiff(job.caseId, job.userId, job.theoryAId!, job.theoryBId!),
  caseReconstructionScenes: (job) => CaseReconstructionSvc.runQueuedScenes(job.caseId, job.userId),
  caseReconstructionEvents: (job) => CaseReconstructionSvc.runQueuedEvents(job.caseId, job.userId),
  casePostExtraction: async (job) => {
    const { runCasePostExtraction } = await import("./case-post-extraction");
    return runCasePostExtraction(job.caseId, job.userId);
  },
  timelineGenerate: (job) => CaseTimelineSvc.runQueuedGenerate(job.caseId, job.userId),
  caseStrategyRefresh: (job) => CaseStrategySvc.runQueued(job.caseId, job.userId),
  witnessScoring: (job) => WitnessScoringSvc.runQueued(job.caseId, job.userId),
  // No controller in front of this one — it's enqueued by runCasePostExtraction and claims its
  // own lock (see WitnessExtractSvc.runQueued), same as casePostExtraction.
  witnessExtract: (job) => WitnessExtractSvc.runQueued(job.caseId, job.userId),
  // Same shape as witnessExtract: enqueued by runCasePostExtraction (and for a Propose's further
  // batches), and claims its own lock.
  damagesExtract: (job) => DamagesExtractSvc.runQueued(job.caseId, job.userId),
  // The damages panel's "Propose from documents": DamagesExtractSvc.propose already claimed the lock.
  damagesExtractPropose: (job) => DamagesExtractSvc.runQueuedPropose(job.caseId, job.userId),
  claimExtract: (job) => ClaimExtractSvc.runQueued(job.caseId, job.userId),
  citationGrounds: (job) => CitationGroundSvc.runQueuedMap(job.caseId, job.userId, job.tenantCode, job.citationGroundsStartedAt),
  // The Missing Evidence pane's own Regenerate: the controller already claimed the lock
  // (MissingEvidenceAiSvc.beginQueued).
  missingEvidence: (job) => MissingEvidenceAiSvc.runQueued(job.caseId),
  // A witness's "Prepare cross-examination": the controller already claimed the lock
  // (CrossExaminationSvc.beginQueued).
  crossExamination: (job) => CrossExaminationSvc.runQueued(job.caseId, job.witnessId!, job.userId),
  caseFinding: (job) => CaseFindingAiSvc.runQueued(job.caseId),
  // A panel's Regenerate: the controller already claimed the lock (CaseFindingAiSvc.beginCategory).
  weaknessRegenerate: (job) => CaseFindingAiSvc.runQueuedCategory(job.caseId, "WEAKNESS", job.userId),
  strengthRegenerate: (job) => CaseFindingAiSvc.runQueuedCategory(job.caseId, "STRENGTH", job.userId),
  legalIssueRegenerate: (job) => CaseFindingAiSvc.runQueuedCategory(job.caseId, "LEGAL_ISSUE", job.userId),
  attackRegenerate: (job) => CaseFindingAiSvc.runQueuedCategory(job.caseId, "ATTACK_STRATEGY", job.userId),
  defenseRegenerate: (job) => CaseFindingAiSvc.runQueuedCategory(job.caseId, "DEFENSE_STRATEGY", job.userId),
  // Law & Precedent's Regenerate: the controller already claimed the lock (CaseFindingAiSvc.beginLawPrecedent).
  lawPrecedentRegenerate: (job) => CaseFindingAiSvc.runQueuedLawPrecedent(job.caseId, job.userId),
  // A pane's own Regenerate for the panes that had no single-pane action (the controller already
  // claimed the lock): Case Summary's outlook, Witnesses, Damages, Audio Overview.
  caseOutlookGenerate: (job) => CaseOutlookAiSvc.runQueued(job.caseId, job.userId, job.sharedOutlookWorkspace && {
    ...job.sharedOutlookWorkspace, side: "LAWYER", userId: job.userId,
  }),
  witnessRefresh: (job) => WitnessScoringSvc.runQueuedRefresh(job.caseId, job.userId),
  damagesRefresh: (job) => DamagesExtractSvc.runQueuedRefresh(job.caseId, job.userId),
  audioOverviewGenerate: (job) => AudioOverviewSvc.runQueued(job.caseId, job.userId),
  contradictions: (job) => EvidenceIntelligenceSvc.runQueuedScan(job.caseId, job.userId),
  caseMindMapGenerate: (job) => CaseMindMapSvc.runQueuedGenerate(job.caseId, job.userId),
  // No controller either: the one coalesced retry after a document change found a map build
  // running (CaseMindMapSvc.scheduleResync). Claims the "caseMindMap" lock itself.
  caseMindMapResync: (job) => CaseMindMapSvc.runResync(job.caseId, job.userId),
  // The client app's Overview tab: the controller (beginQueued) or the post-extraction auto
  // trigger (beginAuto) already claimed the "clientOverview" lock.
  clientOverview: (job) => ClientOverviewSvc.runQueued(job.caseId, job.userId),
  // The client app's Intake tab: the controller (beginQueued) or one of the automatic triggers
  // (scheduleAuto) already claimed the "clientIntake" lock.
  clientIntake: (job) => ClientIntakeSvc.runQueued(job.caseId, job.userId, job.intakeStartedAt, parseAppLanguage(job.language), job.storyRead),
  // Opening the case (ClientIntakeTranslationSvc.start) already claimed the lock.
  clientIntakeTranslation: (job) => ClientIntakeTranslationSvc.runQueued(job.caseId, job.userId, job.intakeStartedAt, job.language),
  // Opening the run in the AI Reasoning pane (TraceTranslationSvc.start) already claimed the lock.
  traceTranslation: (job) => TraceTranslationSvc.runQueued(job.caseId, job.userId, job.turnId, job.traceTranslationStartedAt, job.language),
  // Opening a KR case's Terminal in the other language (CaseContentTranslationSvc.start) already claimed the lock.
  caseContentTranslation: (job) => CaseContentTranslationSvc.runQueued(job.caseId, job.userId, job.contentTranslationStartedAt, job.language, job.sharedOutlookWorkspace),
};

// caseRefresh chains three sequential Chat Wonder calls (contradictions scan, case strategy,
// case finding) — generous enough to cover that plus a retry-once on either of the other two
// kinds' single call. casePostExtraction can chain that same caseRefresh work plus a fourth,
// heavier first-ingest reconstruction + Polly call (see case-post-extraction.ts) — a slower
// worst case than any other kind here, but not a hard ceiling risk: withVisibilityHeartbeat
// keeps renewing on an interval for as long as the job is still running, regardless of total
// elapsed time, so this constant only has to outlast the gap before the first renewal.
const VISIBILITY_TIMEOUT_SECONDS = 900;
// Each job is one (or a few sequential) Chat Wonder call — I/O-bound, not CPU/memory heavy like
// DocumentExtractionQueue's PDF parsing, so a few can run concurrently without real resource
// pressure.
const CONCURRENCY = 3;
// A full case analysis (Refresh analysis, or the one that follows an upload) runs about 16 Chat
// Wonder turns and can take minutes. It may use all but one slot, so a single pane's Regenerate
// (or a witness or damages extraction) starts at once instead of waiting behind three of them
// (Legal Terminal plan, change 14).
const FULL_ANALYSIS_KINDS: ReadonlySet<QueuedAiGenerationKind> = new Set<QueuedAiGenerationKind>(["caseRefresh", "casePostExtraction"]);
const FULL_ANALYSIS_SLOTS = CONCURRENCY - 1;
// Full analyses received while those slots are busy wait here, up to this many; one more goes back
// to the queue for FULL_ANALYSIS_REQUEUE_SECONDS. A waiting one doesn't stop this server fetching
// the jobs that can run now.
const FULL_ANALYSIS_MAX_WAITING = 2;
const FULL_ANALYSIS_REQUEUE_SECONDS = 30;

export function isFullAnalysis(job: Pick<QueuedAiGenerationJob, "kind">): boolean {
  return FULL_ANALYSIS_KINDS.has(job.kind);
}

interface WaitItem {
  job: QueuedAiGenerationJob;
  /** null for the enqueue-failed in-memory fallback — nothing to delete/ack for those. */
  receiptHandle: string | null;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Shared SQS queue for the Legal Terminal's lawyer-triggered Generate/Refresh actions (Refresh
 * Analysis, Red Team, Case Reconstruction). Each used to run its Chat Wonder call(s) directly
 * inside the HTTP request, tying up the connection for as long as the AI took and risking a
 * timeout on a slow reply. Now the controller does only the fast synchronous part (access check
 * + claiming the AiGenerationJob row) and enqueues here; AiGenerationLockSvc.finish (called from
 * each service's runQueued) is what the Terminal's existing useAiJobStatus poll picks up to
 * auto-invalidate the snapshot — no frontend change needed for that part, since that polling
 * already existed to handle "a job finished somewhere other than this click" (see
 * lib/terminal/mutations.ts).
 *
 * One shared queue instead of three near-identical ones: all three jobs are the same shape (one
 * caseId+userId in, lock closed out on completion), so a `kind` field in the message body plus a
 * RUNNERS dispatch table is less to maintain than three copies of this same SQS plumbing.
 */
export default class AiGenerationQueue {
  static enqueueLawyerAction(job: Omit<QueuedAiGenerationJob, "lawyerActionId">): void {
    const site = getRequestContext()?.tenantCode();
    this.enqueue({ ...job, lawyerActionId: randomUUID(), tenantCode: site ? asTenantCode(site) : undefined });
  }

  private static running = false;
  private static active = 0;
  private static activeFullAnalyses = 0;
  private static memoryWait: WaitItem[] = [];

  /** Delayed post-extraction retries also wait in the in-memory fallback, where an immediate
   * delivery would arrive before the persisted backoff has expired. */
  static enqueue(job: QueuedAiGenerationJob, delaySeconds?: number): void {
    if ((job.kind === "clientIntake" || job.kind === "clientIntakeTranslation" || job.kind === "traceTranslation" || job.kind === "caseContentTranslation") && !AI_GENERATION_QUEUE_URL) {
      throw new Error("This job's worker has no generation queue configured.");
    }
    // A job queued while serving a request (a Regenerate, Refresh analysis, or a run queued by another job)
    // keeps that request's app language.
    const language = job.language ?? currentAppLanguage();
    if (language) job = { ...job, language };
    const body = JSON.stringify(job);
    sendMessage(AI_GENERATION_QUEUE_URL, body, delaySeconds).catch((err) => {
      logger.error("Failed to enqueue AI generation job", { err, job });
      const fallback = () => {
        this.memoryWait.push({ job, receiptHandle: null });
        this.pump();
      };
      if (job.kind === "casePostExtraction" && delaySeconds) setTimeout(fallback, delaySeconds * 1000).unref();
      else fallback();
    });
  }

  static start(): void {
    if (this.running) return;
    // receiveMessages() swallows its own errors (by design — see lib/sqs.ts) and returns [],
    // so an empty/missing queue URL (e.g. a deploy that shipped before the AI_GENERATION_QUEUE_URL
    // secret existed) would otherwise make fetchLoop spin on ReceiveMessageCommand with no
    // backoff at all, burning CPU/sockets on the same process as every other queue's worker
    // instead of just quietly doing nothing.
    if (!AI_GENERATION_QUEUE_URL) {
      logger.error("AI generation queue: AI_GENERATION_QUEUE_URL is not set, refusing to start");
      return;
    }
    this.running = true;
    void this.run();
  }

  private static async run(): Promise<void> {
    void this.fetchLoop();
    this.pump();
  }

  private static async fetchLoop(): Promise<void> {
    while (this.running) {
      // A full analysis waiting for its slots doesn't count: the last slot is still free for a pane.
      const available = CONCURRENCY - this.active - (this.memoryWait.length - this.blockedFullAnalyses());
      if (available <= 0) {
        await sleep(200);
        continue;
      }

      const messages = await receiveMessages(AI_GENERATION_QUEUE_URL, available, VISIBILITY_TIMEOUT_SECONDS);
      if (messages.length === 0) continue;

      for (const message of messages) {
        const job = this.parse(message.body);
        if (!job) {
          // Malformed message — drop it rather than let it loop forever.
          void deleteMessage(AI_GENERATION_QUEUE_URL, message.receiptHandle).catch(() => {});
          continue;
        }
        if (isFullAnalysis(job) && this.blockedFullAnalyses() >= FULL_ANALYSIS_MAX_WAITING) {
          void changeMessageVisibility(AI_GENERATION_QUEUE_URL, message.receiptHandle, FULL_ANALYSIS_REQUEUE_SECONDS).catch((err) => {
            logger.warn("AI generation queue: could not hand a full analysis back to the queue", { err, kind: job.kind, caseId: job.caseId });
          });
          continue;
        }
        this.memoryWait.push({ job, receiptHandle: message.receiptHandle });
      }
      this.pump();
    }
  }

  private static parse(body: string): QueuedAiGenerationJob | null {
    try {
      const parsed = JSON.parse(body) as Partial<QueuedAiGenerationJob>;
      if (
        parsed &&
        typeof parsed.caseId === "string" &&
        typeof parsed.userId === "string" &&
        typeof parsed.kind === "string" &&
        parsed.kind in RUNNERS
      ) {
        return parsed as QueuedAiGenerationJob;
      }
    } catch {
      // fallthrough to the error log below
    }
    logger.error("AI generation queue: malformed message", { body });
    return null;
  }

  /** Full analyses waiting here for one of their slots. */
  private static blockedFullAnalyses(): number {
    return this.activeFullAnalyses >= FULL_ANALYSIS_SLOTS ? this.memoryWait.filter((item) => isFullAnalysis(item.job)).length : 0;
  }

  private static pump(): void {
    if (!this.running) return;

    while (this.active < CONCURRENCY) {
      // First in, first out, except that a full analysis waits while it would take the last slot.
      const index = this.memoryWait.findIndex((item) => !isFullAnalysis(item.job) || this.activeFullAnalyses < FULL_ANALYSIS_SLOTS);
      if (index === -1) break;
      const [item] = this.memoryWait.splice(index, 1);
      this.runOne(item);
    }
  }

  private static runOne(item: WaitItem): void {
    this.active += 1;
    const full = isFullAnalysis(item.job);
    if (full) this.activeFullAnalyses += 1;
    const startedAt = Date.now();
    void withVisibilityHeartbeat(AI_GENERATION_QUEUE_URL, item.receiptHandle, VISIBILITY_TIMEOUT_SECONDS, async () => {
      // Every AI job passes through here, whichever route or service queued it - including the
      // ones no button starts (automatic analysis, witness/damages extraction, map resync) and
      // jobs queued before the person withdrew. The routes refuse up front; this is the backstop.
      // A lock a controller already claimed for this job is left to expire through the usual
      // stale-job rule (utils/ai-generation-lock.utils).
      if (!(await ConsentSvc.mayRunAi(item.job.userId))) {
        logger.info("AI generation queue: job skipped, AI processing consent is withdrawn", {
          kind: item.job.kind,
          caseId: item.job.caseId,
          userId: item.job.userId,
        });
        return;
      }
      const { job } = item;
      const run = () => runWithAppLanguage(parseAppLanguage(job.language), () => RUNNERS[job.kind](job));
      if (!job.lawyerActionId) return run();
      return runLawyerTierAction({
        actionId: job.lawyerActionId, userId: job.userId, tenantCode: job.tenantCode, caseId: job.caseId, feature: job.kind,
      }, run);
    })
      // The runner already records FAILED on the AiGenerationJob row (AiGenerationLockSvc
      // .finishWith) — this catch only stops the rejection from going unhandled.
      .catch((err) => {
        logger.error("AI generation queue: job failed", { err, job: item.job, durationMs: Date.now() - startedAt });
      })
      .finally(async () => {
        if (item.receiptHandle) {
          await deleteMessage(AI_GENERATION_QUEUE_URL, item.receiptHandle).catch((err) => {
            logger.error("AI generation queue: failed to delete message", { err, job: item.job });
          });
        }
        this.active -= 1;
        if (full) this.activeFullAnalyses -= 1;
        this.pump();
      });
  }
}

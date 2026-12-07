import DocumentRepo from "../repositories/document.repository";
import CaseRepo from "../repositories/case.repository";
import CaseAccess from "../utils/case-access";
import AiGenerationLockSvc from "../services/ai-generation-lock.service";
import ClientOverviewSvc from "../services/client-overview.service";
import ClientIntakeSvc from "../services/client-intake.service";
import { computeReadySetFingerprint } from "../utils/ready-set-fingerprint";
import ConsentSvc from "../services/consent.service";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";

/** Wait until a bulk upload burst stops finishing files, then run case-level AI once. */
const QUIET_SECONDS = 20;

/**
 * Contradiction scan + case strategy + findings are case-wide. Running them after every READY
 * file would mean 2,000 Chat Wonder jobs for a 2,000-document dump. Debounce until the
 * extraction queue for that case has gone quiet and the READY document set has actually changed
 * since the last refresh.
 *
 * Durable by design: this enqueues a delayed SQS message (AiGenerationQueue, kind
 * "casePostExtraction") instead of holding an in-process setTimeout — a process restart or a
 * second API instance mid-upload no longer silently drops the scheduled fire the way an
 * in-memory timer would. The trade-off: SQS has no way to reset/cancel an in-flight delayed
 * message, so unlike a setTimeout-based debounce, a burst of triggers within the quiet window
 * sends one message per trigger rather than collapsing to one. That's cheap — each early message
 * just finds documents still PENDING or the READY set unchanged and exits quickly (see
 * runCasePostExtraction below) — and it means the eventual real run is attributed to whichever
 * trigger's message happens to be the one that finds pending == 0 and a changed fingerprint, not
 * necessarily the chronologically last caller: a disclosed relaxation of "most recent caller
 * wins" in exchange for surviving restarts/multiple instances.
 *
 * `userId` is the actor to run the eventual refresh as — CaseRefreshSvc's downstream calls
 * (CaseAccess checks inside its sub-services, audit rows) all expect a real user, never a
 * synthetic "system" actor, so every call site threads through whoever actually caused the
 * corpus change (the uploader for an extraction finishing, the deleter for a removed document).
 */
export function scheduleCasePostExtraction(caseId: string, userId: string): void {
  void (async () => {
    try {
      if (!(await CaseRepo.exists(caseId))) return;
      if (await DocumentRepo.countPendingExtractionByCase(caseId) || await CaseRepo.isClientWorkspaceCase(caseId)) {
        await enqueueTrigger(caseId, userId, QUIET_SECONDS);
        return;
      }
      const [docs, previousFingerprint] = await Promise.all([
        DocumentRepo.listAllByCase(caseId), CaseRepo.getReadySetFingerprint(caseId),
      ]);
      const CaseRefreshSvc = (await import("../services/case-refresh.service")).default;
      const { nextAt } = await CaseRefreshSvc.automaticEligibility(caseId, docs, previousFingerprint);
      if (Number.isFinite(nextAt)) await enqueueTrigger(caseId, userId, retryDelay(nextAt));
    } catch (err) {
      logger.error("Case post-extraction: failed to schedule via AiGenerationQueue", { err, caseId, userId });
    }
  })();
}

async function enqueueTrigger(caseId: string, userId: string, delaySeconds: number) {
  const AiGenerationQueue = (await import("./ai-generation.queue")).default;
  AiGenerationQueue.enqueue({ kind: "casePostExtraction", caseId, userId }, delaySeconds);
}

function retryDelay(nextAt: number) {
  return Math.max(QUIET_SECONDS, Math.ceil((nextAt - Date.now()) / 1000));
}

/** Run by AiGenerationQueue's worker once a "casePostExtraction" message's SQS delay elapses.
 * Always re-reads live state (pending count, READY set, lock status) rather than trusting
 * anything captured at schedule time — required both for the fingerprint/pending-count
 * coalescing described above and so a message that outlived a restart still acts on current
 * reality, not stale state. */
export async function runCasePostExtraction(caseId: string, userId: string): Promise<void> {
  try {
    if (!(await CaseRepo.exists(caseId))) {
      return;
    }

    // This runs without anyone pressing a button, on behalf of whoever uploaded or deleted the
    // document. If they have switched AI processing off, the case is left as it is: no analysis
    // is started (and no lock was taken yet, so nothing is left half-done).
    if (!(await ConsentSvc.mayRunAi(userId))) {
      logger.info("Case post-extraction: skipped, AI processing consent is withdrawn", { caseId, userId });
      return;
    }

    const pending = await DocumentRepo.countPendingExtractionByCase(caseId);
    if (pending > 0) {
      await enqueueTrigger(caseId, userId, QUIET_SECONDS);
      return;
    }

    const docs = await DocumentRepo.listAllByCase(caseId);
    const fingerprint = computeReadySetFingerprint(docs);
    const previousFingerprint = await CaseRepo.getReadySetFingerprint(caseId);
    const readySetChanged = fingerprint !== previousFingerprint;

    // A client case (ilovelawyer-client, USER accounts) never runs the lawyer's CaseRefreshSvc
    // pipeline — contradictions, outlook, red team, the mind map, Case Reconstruction and
    // witness/damages extraction are all Terminal-only and a client case never had them. Its own,
    // much smaller job (ClientOverviewSvc) runs instead, only on a changed READY set, and only
    // this function's own run counts as "the last successful refresh" for readySetChanged — a
    // client case's Case.readySetFingerprint is otherwise never written, so this check is what
    // keeps a quiet (unchanged) re-trigger from spending an overview run for nothing.
    if (await CaseRepo.isClientWorkspaceCase(caseId)) {
      // The evidence step's notes on the newly read documents, first: the client is waiting on the
      // screen for them, they're quick, and the intake reading below reads them too. Only on a case
      // in that step; never throws. Imported here: the evidence service sits above this queue's
      // imports.
      const ClientEvidenceSvc = (await import("../services/client-evidence.service")).default;
      await ClientEvidenceSvc.draftNotes(caseId, userId);
      // The overview can fail outright (on KR its panes have no prompts yet, so every part fails):
      // that must never stop the notes or the intake reading, so it's kept to itself.
      if (readySetChanged && (await ClientOverviewSvc.beginAuto(caseId))) {
        try {
          await ClientOverviewSvc.runQueued(caseId, userId, "post-extraction");
          logger.info("Client overview: automatic run completed", { caseId });
        } catch (err) {
          logger.warn("Client overview: automatic run failed, carrying on", { err, caseId });
        }
      }
      // The Intake tab's own trigger (ClientIntakeSvc), run alongside the overview's while both
      // exist (docs/plans/client-side-compressed-meteor.md Phase 6 retires the overview once the
      // client app has moved over). scheduleAuto has its own fingerprint check, so this is safe
      // to call on every quiet re-trigger too, not just when the READY set actually changed.
      await ClientIntakeSvc.scheduleAuto(caseId, userId, "document");
      await CaseRepo.setReadySetFingerprint(caseId, fingerprint);
      return;
    }

    await CaseAccess.assertCanEdit(caseId, userId);
    const CaseRefreshSvc = (await import("../services/case-refresh.service")).default;
    const eligible = await CaseRefreshSvc.automaticEligibility(caseId, docs, previousFingerprint);
    if (eligible.nextAt > Date.now()) return;

    if (await AiGenerationLockSvc.runningPaneJob(caseId)) {
      await enqueueTrigger(caseId, userId, QUIET_SECONDS);
      return;
    }
    try {
      await AiGenerationLockSvc.begin(caseId, "caseRefresh", eligible.row);
    } catch (err) {
      if (!(err instanceof HttpError && err.statusCode === 409)) throw err;
      await enqueueTrigger(caseId, userId, QUIET_SECONDS);
      return;
    }

    try {
      await CaseRefreshSvc.runQueued(caseId, userId, "post-extraction");
    } finally {
      // Only the worker that attempted a refresh schedules follow-ups. Duplicate messages
      // during a cooldown above simply return. Re-read the corpus for edits made mid-run.
      const [liveDocs, lastFingerprint] = await Promise.all([
        DocumentRepo.listAllByCase(caseId), CaseRepo.getReadySetFingerprint(caseId),
      ]);
      const { nextAt } = await CaseRefreshSvc.automaticEligibility(caseId, liveDocs, lastFingerprint);
      if (Number.isFinite(nextAt)) {
        await enqueueTrigger(caseId, userId, retryDelay(nextAt));
      }
    }
  } catch (err) {
    logger.error("Case refresh failed", { err, caseId, userId, source: "auto" });
  }
}

import HttpError from "../utils/http-error";
import CaseAccess from "../utils/case-access";
import { aiJobMaxRunMs, AI_JOB_TIMED_OUT_MESSAGE, AiGenerationKind, HEARTBEAT_INTERVAL_MS, PANE_REGENERATE_KINDS } from "../constants";
import { runWithAiJobSignal } from "../lib/ai-job-abort";
import { AiJobTimedOutError, isJobOverdue, isJobStale, isUniqueConstraintError } from "../utils/ai-generation-lock.utils";
import AiGenerationJobRepo from "../repositories/ai-generation-job.repository";
import { emitToCase } from "../lib/socket";
import { bumpCaseSnapshotSoon } from "../utils/case-snapshot-cache";
import logger from "../utils/logger";
import LlmUsageSvc from "./llm-usage.service";
import { Prisma } from "@prisma/client";

function wasReplaced(err: unknown) {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025";
}

/**
 * Generic "is a generation currently running" lock, shared by every Chat-Wonder-backed
 * Generate/Refresh/Scan action — see the schema comment on AiGenerationJob for why this exists
 * (a page refresh mid-generation otherwise looks idle, inviting a duplicate click/enqueue).
 */
export default class AiGenerationLockSvc {
  /**
   * Best-effort live push to every viewer of `subjectId` (a caseId) currently watching this
   * case's Terminal — see lib/socket.ts's AiJobSocketEvent/AiJobSocketPayload. Both begin() and
   * finish() below are the single choke point every one of the 8 AiGenerationQueue kinds funnels
   * through (including casePostExtraction, which calls begin() directly with no controller in
   * front of it — see case-post-extraction.ts) — so putting the emit here, once, covers all of
   * them. Wrapped in try/catch, same as DocumentExtractionSvc.emit: this is a live-UX shortcut
   * over the DB-backed GET /ai-jobs/:kind poll, which stays correct regardless of push delivery,
   * so a throwing/disconnected socket layer must never affect the lock transition itself.
   */
  private static emit(
    subjectId: string,
    event: "ai-job:started" | "ai-job:progress" | "ai-job:done" | "ai-job:failed",
    kind: AiGenerationKind,
    row: { status: string; startedAt: Date; finishedAt: Date | null; error: string | null; stage?: string | null },
  ): void {
    // Every pane write in a job lands between these transitions, so a cached snapshot goes first.
    bumpCaseSnapshotSoon(subjectId);
    try {
      emitToCase(subjectId, event, {
        caseId: subjectId,
        kind,
        status: row.status,
        startedAt: row.startedAt.toISOString(),
        finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
        error: row.error,
        stage: row.stage ?? null,
      });
    } catch (err) {
      logger.warn("AiGenerationLockSvc: emitToCase failed, continuing without it", { err, event, subjectId, kind });
    }
  }

  /** A pane's own Regenerate refuses to start (409) while the case analysis runs: the analysis is
   * about to rewrite that pane anyway, and the Terminal disables the button for the same reason. */
  static async assertAnalysisIdle(caseId: string): Promise<void> {
    const refresh = await this.getStatus(caseId, "caseRefresh");
    if (refresh?.status === "IN_PROGRESS" && !isJobStale(refresh)) {
      throw new HttpError("The case analysis is updating this pane — try again when it finishes", 409);
    }
  }

  /** The pane job (PANE_REGENERATE_KINDS) currently running on the case, if any — a live one, not
   * a run a restart left behind. */
  static async runningPaneJob(caseId: string): Promise<AiGenerationKind | null> {
    const rows = await AiGenerationJobRepo.listInProgress(caseId, PANE_REGENERATE_KINDS);
    const live = rows.find((row) => !isJobStale(row));
    return live ? (live.kind as AiGenerationKind) : null;
  }

  /** "Refresh analysis" refuses (409, code PANE_REGENERATING) while a pane's own Regenerate runs:
   * the two would write the same rows, and the analysis's later waves would read the pane's old
   * content. `details.kind` names the pane's job so the client can say which pane to wait for. */
  static async assertNoPaneRunning(caseId: string): Promise<void> {
    const kind = await this.runningPaneJob(caseId);
    if (kind) {
      throw new HttpError("A pane is regenerating — refresh the analysis when it finishes", 409, "PANE_REGENERATING", { kind });
    }
  }

  static async getStatus(subjectId: string, kind: AiGenerationKind) {
    return AiGenerationJobRepo.findBySubjectAndKind(subjectId, kind);
  }

  static serializeStatus(row: Awaited<ReturnType<typeof AiGenerationJobRepo.findBySubjectAndKind>>) {
    if (!row) return null;
    const { refreshProgress, refreshWorkerId: _worker, refreshOutcome, ...status } = row;
    // The case analysis also says when each step last made its pane's content, for the Terminal's
    // per-pane "last updated" line. The rest of its progress stays internal.
    const stepRanAt = (refreshProgress as { ranAt?: Record<string, string> } | null)?.ranAt;
    return { ...status, ...(refreshOutcome ? { refreshOutcome } : {}), ...(stepRanAt ? { stepRanAt } : {}) };
  }

  /** GET /api/my-cases/:caseId/ai-jobs/:kind — case-access-checked status lookup, reused by
   * every case-scoped Generate/Refresh/Scan button's polling hook. */
  static async getStatusForCase(caseId: string, userId: string, kind: AiGenerationKind) {
    await CaseAccess.loadAccessibleCase(caseId, userId);
    const row = await this.getStatus(caseId, kind);
    // A run the server never finished (it crashed or restarted mid-run) stays IN_PROGRESS, and the
    // panel polling it would show "updating" forever. Once its heartbeat has gone silent — the
    // same test `begin` uses to reclaim it — close it out as failed instead.
    // A run still alive but past AI_JOB_MAX_RUN_MINUTES is closed the same way, matched on its start
    // time alone since its heartbeat is still moving.
    if (row?.status === "IN_PROGRESS" && (isJobStale(row) || isJobOverdue(row, kind))) {
      const overdue = !isJobStale(row);
      logger.warn(overdue ? "AiGenerationLockSvc: closing a run past its time limit" : "AiGenerationLockSvc: closing a run that never finished",
        { caseId, kind, startedAt: row.startedAt });
      try {
        if (overdue) await this.finish(caseId, kind, "FAILED", AI_JOB_TIMED_OUT_MESSAGE, row.startedAt);
        else await this.finish(caseId, kind, "FAILED", "Interrupted: the run stopped before it finished. Try again.", undefined, row);
      } catch (err) {
        if (!wasReplaced(err)) throw err;
      }
      return this.getStatus(caseId, kind);
    }
    return row;
  }

  /** getStatusForCase for several kinds: one access check and one read for all of them, closing out
   * a stale run the same way. Kinds that never ran are absent. */
  static async getStatusesForCase(caseId: string, userId: string, kinds: AiGenerationKind[]) {
    await CaseAccess.loadAccessibleCase(caseId, userId);
    const rows = await AiGenerationJobRepo.listBySubjectAndKinds(caseId, kinds);
    const out: Partial<Record<AiGenerationKind, (typeof rows)[number]>> = {};
    for (const row of rows) {
      const kind = row.kind as AiGenerationKind;
      if (row.status === "IN_PROGRESS" && isJobStale(row)) {
        logger.warn("AiGenerationLockSvc: closing a run that never finished", { caseId, kind, startedAt: row.startedAt });
        try {
          await this.finish(caseId, kind, "FAILED", "Interrupted: the run stopped before it finished. Try again.", undefined, row);
        } catch (err) {
          if (!wasReplaced(err)) throw err;
        }
        const fresh = await this.getStatus(caseId, kind);
        if (fresh) out[kind] = fresh;
        continue;
      }
      out[kind] = row;
    }
    return out;
  }

  /**
   * Marks a job IN_PROGRESS, or throws HttpError(409) if one is already running and not stale.
   * The common case (no prior row for this subject+kind) is a plain INSERT, so the database's
   * own unique constraint — not an application-level check-then-write — is what actually
   * prevents two concurrent callers from both starting a fresh job. Reclaiming an existing row
   * compares the observed status, start time and heartbeat before changing it.
   */
  static async begin(
    subjectId: string, kind: AiGenerationKind, expected?: { startedAt: Date; status: string } | null,
    onStarted?: (startedAt: Date) => void,
  ): Promise<void> {
    const conflict = () => new HttpError(`${kind} generation is already in progress`, 409);
    try {
      if (expected) {
        const existing = await this.getStatus(subjectId, kind);
        if (!existing || existing.startedAt.getTime() !== expected.startedAt.getTime() || existing.status !== expected.status ||
            (existing.status === "IN_PROGRESS" && !isJobStale(existing))) throw conflict();
        const row = await AiGenerationJobRepo.markInProgress(subjectId, kind, existing);
        onStarted?.(row.startedAt);
        this.emit(subjectId, "ai-job:started", kind, row);
        return;
      }
      const row = await AiGenerationJobRepo.create(subjectId, kind);
      onStarted?.(row.startedAt);
      this.emit(subjectId, "ai-job:started", kind, row);
      return;
    } catch (err) {
      if (wasReplaced(err) || (expected === null && isUniqueConstraintError(err))) throw conflict();
      if (!isUniqueConstraintError(err)) throw err;
    }

    const existing = await this.getStatus(subjectId, kind);
    if (!existing || (existing.status === "IN_PROGRESS" && !isJobStale(existing))) {
      throw conflict();
    }
    try {
      const row = await AiGenerationJobRepo.markInProgress(subjectId, kind, existing);
      onStarted?.(row.startedAt);
      this.emit(subjectId, "ai-job:started", kind, row);
    } catch (err) {
      if (!wasReplaced(err)) throw err;
      throw conflict();
    }
  }

  /**
   * Records how far a running job has got (AiGenerationJob.stage) and pushes ai-job:progress, so
   * the UI can show real steps instead of a bare spinner — persisted, not just pushed, because a
   * page loaded mid-job reads the row and a stage can last a long time with nothing else
   * happening. Best-effort: callers fire this without awaiting the outcome, and a failure is
   * logged, never thrown, since a missed progress tick must not fail the generation itself. A
   * report for a job that has already finished is dropped (see updateStage).
   */
  static async setStage(subjectId: string, kind: AiGenerationKind, stage: string, workerId?: string): Promise<void> {
    try {
      if (!(await AiGenerationJobRepo.updateStage(subjectId, kind, stage, workerId))) return;
      const row = await this.getStatus(subjectId, kind);
      if (row?.status === "IN_PROGRESS") this.emit(subjectId, "ai-job:progress", kind, row);
    } catch (err) {
      logger.warn("AiGenerationLockSvc: setStage failed, continuing without it", { err, subjectId, kind, stage });
    }
  }

  static async finish(
    subjectId: string,
    kind: AiGenerationKind,
    status: "DONE" | "FAILED",
    error?: string,
    owner?: string | Date,
    interrupted?: { startedAt: Date; heartbeatAt?: Date | null },
  ): Promise<void> {
    const row = await AiGenerationJobRepo.updateStatus(subjectId, kind, status, error, owner, interrupted);
    if (row) this.emit(subjectId, status === "DONE" ? "ai-job:done" : "ai-job:failed", kind, row);
  }

  /**
   * Wraps an existing generate/scan function: begin → run → finish(DONE) on success,
   * finish(FAILED) + rethrow on error. Every synchronous (request-thread) AI-generation call
   * site uses this instead of calling Chat Wonder directly.
   */
  static async run<T>(subjectId: string, kind: AiGenerationKind, fn: () => Promise<T>): Promise<T> {
    await this.begin(subjectId, kind);
    return this.finishWith(subjectId, kind, fn);
  }

  /**
   * Same run→finish(DONE)/finish(FAILED) wrapping as `run`, minus the `begin()` call — for a
   * job whose IN_PROGRESS row was already created synchronously (e.g. by a controller, before
   * handing off to AiGenerationQueue) and just needs the actual work run and the lock closed
   * out. Calling `run` here instead would throw 409 against the row `begin()` just created.
   * Refresh workers supply their lease ID. KR citation mapping supplies the generation start time.
   */
  static async finishWith<T>(subjectId: string, kind: AiGenerationKind, fn: () => Promise<T>, owner?: string | Date): Promise<T> {
    const stopHeartbeat = this.startHeartbeat(subjectId, kind, owner);
    let deadline: NodeJS.Timeout | undefined;
    try {
      // Every LLM call the work makes (Chat Wonder, Jev, embeddings) is attributed to the case's
      // user and organization in the usage ledger. The work runs under this job's abort signal.
      const abort = new AbortController();
      const work = runWithAiJobSignal(abort.signal, () => LlmUsageSvc.runInCaseScope(subjectId, fn));
      // Past the kind's time limit the job is closed as FAILED below, so its poll ends, and the
      // signal fires: the Chat Wonder calls still open for it are cut off, so the work fails soon
      // after instead of writing its panes after the job ended. A step that isn't waiting on Chat
      // Wonder can still settle later: its outcome is dropped, and a refresh worker's own writes
      // already stop once the row is no longer IN_PROGRESS.
      const limitMs = aiJobMaxRunMs(kind);
      const timedOut = limitMs > 0
        ? new Promise<never>((_, reject) => {
          deadline = setTimeout(() => {
            const error = new AiJobTimedOutError();
            abort.abort(error);
            reject(error);
          }, limitMs);
          deadline.unref?.();
        })
        : null;
      if (timedOut) work.catch(() => undefined);
      const result = timedOut ? await Promise.race([work, timedOut]) : await work;
      clearTimeout(deadline);
      stopHeartbeat();
      await this.finish(subjectId, kind, "DONE", undefined, owner);
      return result;
    } catch (err) {
      clearTimeout(deadline);
      stopHeartbeat();
      if (err instanceof AiJobTimedOutError) logger.error("AiGenerationLockSvc: run passed its time limit", { subjectId, kind, limitMs: aiJobMaxRunMs(kind) });
      const message = err instanceof AiJobTimedOutError ? err.message
        : typeof owner === "string" && (!(err instanceof HttpError) || !err.code?.startsWith("CASE_REFRESH_"))
        ? "The case refresh could not finish."
        : err instanceof Error ? err.message : String(err);
      try {
        await this.finish(subjectId, kind, "FAILED", message, owner);
      } catch (finishError) {
        if (typeof owner !== "string" || !wasReplaced(finishError)) throw finishError;
      }
      throw err;
    }
  }

  /** Stamps the job's heartbeat now and every HEARTBEAT_INTERVAL_MS until the returned stop is
   * called, so a run lost to a restart is recognised by its silence (isJobStale) instead of
   * looking busy for as long as the slowest legitimate run could take. Best-effort: a failed
   * stamp is logged, never thrown. */
  private static startHeartbeat(subjectId: string, kind: AiGenerationKind, owner?: string | Date): () => void {
    const beat = () =>
      AiGenerationJobRepo.touchHeartbeat(subjectId, kind, owner).catch((err) =>
        logger.warn("AiGenerationLockSvc: heartbeat failed", { err, subjectId, kind }),
      );
    void beat();
    const timer = setInterval(() => void beat(), HEARTBEAT_INTERVAL_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }
}

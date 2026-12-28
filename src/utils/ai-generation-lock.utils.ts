import { Prisma } from "@prisma/client";
import HttpError from "./http-error";
import { aiJobMaxRunMs, AI_JOB_TIMED_OUT_MESSAGE, HEARTBEAT_STALE_AFTER_MS, STALE_AFTER_MS } from "../constants";

/** Whether an IN_PROGRESS job was abandoned. Once its work has started, only a silent heartbeat
 * counts; before that (still queued), its age since startedAt. */
export function isJobStale(job: { startedAt: Date; heartbeatAt?: Date | null }, now: Date = new Date()): boolean {
  if (job.heartbeatAt) return now.getTime() - job.heartbeatAt.getTime() > HEARTBEAT_STALE_AFTER_MS;
  return now.getTime() - job.startedAt.getTime() > STALE_AFTER_MS;
}

/** Whether an IN_PROGRESS job has run past AI_JOB_MAX_RUN_MINUTES since it started, alive or not. */
/** Whether a still-alive IN_PROGRESS job has run past its kind's time limit, as the poll sees it.
 * startedAt is when the job was queued, so the poll allows the longest a job can wait in the queue
 * (STALE_AFTER_MS) on top: the worker's own timer in finishWith, which counts from when the work
 * starts, then always ends the run first, and the poll only closes a run whose worker didn't. */
export function isJobOverdue(job: { startedAt: Date; kind?: string }, kind?: string, now: Date = new Date()): boolean {
  const limit = aiJobMaxRunMs(kind ?? job.kind);
  return limit > 0 && now.getTime() - job.startedAt.getTime() > limit + STALE_AFTER_MS;
}

/** Thrown inside AiGenerationLockSvc.finishWith when a run passes AI_JOB_MAX_RUN_MINUTES. An
 * HttpError, so a request that ran the job itself (AiGenerationLockSvc.run) answers 504 with this
 * message rather than a bare 500. */
export class AiJobTimedOutError extends HttpError {
  constructor() {
    super(AI_JOB_TIMED_OUT_MESSAGE, 504, "AI_JOB_TIMED_OUT");
    this.name = "AiJobTimedOutError";
  }
}

export function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

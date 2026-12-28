// A job still waiting in the queue has no heartbeat yet. Past this age, such a lock is treated as
// abandoned (the message was lost) and silently reclaimed rather than blocking every future attempt.
export const STALE_AFTER_MS = 10 * 60 * 1000;

// While a job's work runs, AiGenerationLockSvc.finishWith stamps AiGenerationJob.heartbeatAt this
// often. A run that stops stamping for HEARTBEAT_STALE_AFTER_MS was lost to an API restart or
// crash, however long legitimate runs of its kind take — the analysis refresh can run for many
// minutes, but it never goes this long without a heartbeat.
export const HEARTBEAT_INTERVAL_MS = 30 * 1000;
export const HEARTBEAT_STALE_AFTER_MS = 2 * 60 * 1000;

// The longest one AI job may run, however alive its worker still is. A heartbeat only proves the
// process is up: a run stuck on a slow or hung step keeps stamping it, and the Studio cards and
// Terminal panes polling the job would show "Updating…" with no end. Past this, the run is closed
// as FAILED (AiGenerationLockSvc.finishWith, and getStatusForCase for a run that started before
// this limit existed), so the poll ends and the lawyer can run it again. AI_JOB_MAX_RUN_MINUTES
// overrides it (minutes); 0 or less turns the limit off.
export function aiJobMaxRunMs(): number {
  // Read per call so a test can flip it.
  const minutes = Number(process.env.AI_JOB_MAX_RUN_MINUTES ?? 30);
  return Number.isFinite(minutes) && minutes > 0 ? minutes * 60 * 1000 : 0;
}

/** What a run closed by AI_JOB_MAX_RUN_MINUTES says, on the job row and to the app. */
export const AI_JOB_TIMED_OUT_MESSAGE = "Timed out: the run took too long and was stopped. Try again.";

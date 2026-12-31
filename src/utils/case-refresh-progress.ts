import { createHash, randomUUID } from "node:crypto";
import { RefreshProgress, RefreshStep, RefreshStepOutcome, refreshDependencies, refreshSteps } from "../types/case-refresh";
import HttpError from "./http-error";
import { computeReadySetFingerprint } from "./ready-set-fingerprint";

// Bump when a deployment changes what refresh can generate. Legacy cases with an unchanged
// corpus still use the maintenance path until a document changes or a lawyer explicitly refreshes.
const GENERATION_VERSION = 2;
const MAX_ATTEMPTS = 3;
export const REFRESH_RETRY_SECONDS = 30;

type RefreshDocument = { id: string; ragStatus: string; extractionRevision?: string | null; status?: string | null };

export function refreshCorpus(docs: RefreshDocument[]) {
  const identities = (rows: RefreshDocument[]) =>
    rows
      .map((d): [string, string, string | null] => [d.id, d.ragStatus, d.extractionRevision ?? null])
      .sort(([a], [b]) => a.localeCompare(b));
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const ready = docs.filter((d) => d.ragStatus === "READY");
  const inputKey = hash(identities(docs));
  return {
    key: hash([GENERATION_VERSION, inputKey]),
    inputKey,
    mapKey: hash(identities(ready.filter((d) => d.status !== "ARCHIVED"))),
    fingerprint: computeReadySetFingerprint(docs),
    hasRevision: ready.some((d) => d.extractionRevision != null),
  };
}

export function prepareRefreshProgress(
  saved: RefreshProgress | null,
  corpus: ReturnType<typeof refreshCorpus>,
  previousFingerprint: string | null,
): RefreshProgress {
  if (saved?.key === corpus.key) {
    const steps = { ...saved.steps };
    if (saved.mapKey !== corpus.mapKey) delete steps.mindMap;
    return { ...saved, mapKey: corpus.mapKey, steps };
  }
  const sameInput = !!saved && saved.inputKey === corpus.inputKey;
  const legacyUnchanged = !saved && !corpus.hasRevision && previousFingerprint === corpus.fingerprint;
  // New generator versions reopen failed work on the same documents. Completed operations
  // stay reusable, with a separate corpus check for the map's archive scope.
  const steps: RefreshProgress["steps"] = sameInput
    ? Object.fromEntries(Object.entries(saved.steps).filter(([step, state]) =>
        !incomplete(state.outcome) && (step !== "mindMap" || saved.mapKey === corpus.mapKey),
      ))
    : {};
  return {
    mode: sameInput ? saved.mode : legacyUnchanged ? "maintenance" : "full",
    key: corpus.key,
    inputKey: corpus.inputKey,
    mapKey: corpus.mapKey,
    successfulKey: saved?.successfulKey,
    steps,
    inputs: saved?.inputs,
    runs: saved?.runs,
    ranAt: saved?.ranAt,
  };
}

/** Notes when a step last succeeded, for the pane's "last updated" line. Any other ending (skipped
 * as unchanged, failed, deferred) keeps the time of the run whose content the pane still shows. */
export function recordStepRan(progress: RefreshProgress, step: RefreshStep, outcome: RefreshStepOutcome, at: Date = new Date()) {
  if (outcome.status !== "succeeded") return;
  progress.ranAt = { ...progress.ranAt, [step]: at.toISOString() };
}

/** What a step's output depends on besides the documents: the case's tenant, UK jurisdiction and
 * reply language (caseKey), and the lawyer's edits to the panes (editsKey). */
export interface RefreshStepContext {
  inputKey: string;
  mapKey: string;
  caseKey: string;
  editsKey: string;
}

const hashOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * A step's input key: the same key means the step would read the same input as when it last
 * finished, so a refresh can skip it (Legal Terminal plan, change 8). It covers the generator
 * version, the documents (every step reads them; the map its own archive scope too), the case
 * settings, and, for a step that reads other panes, the lawyer's edits and the last run of each
 * step it depends on. When in doubt a part is in the key: an extra rerun costs a call, a missing
 * part leaves a pane stale.
 */
export function refreshStepKey(step: RefreshStep, context: RefreshStepContext, progress: RefreshProgress): string {
  const dependencies: readonly RefreshStep[] = refreshDependencies[step];
  return hashOf([
    GENERATION_VERSION, step, context.inputKey, step === "mindMap" ? context.mapKey : null, context.caseKey,
    dependencies.length ? context.editsKey : null, dependencies.map((d) => progress.runs?.[d] ?? null),
  ]);
}

/** Notes a finished step's key, and a run id for the steps downstream: a new answer each time it
 * succeeds; the same id when it ended the same way without asking the AI (no input, say). */
export function recordStepKey(progress: RefreshProgress, step: RefreshStep, key: string, outcome: RefreshStepOutcome) {
  progress.inputs = { ...progress.inputs, [step]: key };
  if (outcome.status === "skipped" && outcome.reason === "unchanged") return;
  progress.runs = { ...progress.runs, [step]: hashOf([key, outcome.status === "succeeded" ? randomUUID() : outcome]) };
}

const maintenanceSteps: RefreshStep[] = ["witnessExtraction", "damagesExtraction", "mindMap"];

export function stepsFor(progress: RefreshProgress): RefreshStep[] {
  return progress.mode === "full" ? refreshSteps : maintenanceSteps;
}

export function incomplete(outcome: RefreshStepOutcome): boolean {
  return outcome.status === "failed" || (outcome.status === "skipped" && "retryable" in outcome);
}

export function unmetPrerequisites(step: RefreshStep, progress: RefreshProgress): RefreshStep[] {
  return refreshDependencies[step].filter((dependency) => {
    const outcome = progress.steps[dependency]?.outcome;
    return outcome && incomplete(outcome);
  });
}

// The earliest time any step can run. Deferred dependants wait for their upstream step;
// terminal upstream failures leave them blocked until a different corpus or explicit retry.
export function nextRefreshAt(progress: RefreshProgress): number {
  const dueAt = (step: RefreshStep): number => {
    const state = progress.steps[step];
    if (state && (!incomplete(state.outcome) || !("retryable" in state.outcome) || !state.outcome.retryable)) {
      if (state.outcome.status !== "skipped" || !("prerequisites" in state.outcome)) return Infinity;
    }
    const dependencies = unmetPrerequisites(step, progress);
    const ownDueAt = state?.retryAt ?? 0;
    if (!dependencies.length) return ownDueAt;
    return Math.max(ownDueAt, ...dependencies.map(dueAt));
  };
  const next = Math.min(...stepsFor(progress).map(dueAt));
  // A worker may have persisted its last step and died before writing the summary and stamps.
  return next === Infinity && progress.settled === false ? 0 : next;
}

export function classifyRefreshError(err: unknown): RefreshStepOutcome {
  if (err instanceof HttpError) {
    if (err.statusCode === 409) return { status: "skipped", reason: "busy", retryable: true };
    if (err.statusCode === 501) return { status: "failed", reason: "unsupported", retryable: false };
    if (err.code === "REFRESH_INVALID_OUTPUT") return { status: "failed", reason: "invalid_output", retryable: true };
    if (err.statusCode < 500 && err.statusCode !== 408 && err.statusCode !== 429) {
      return { status: "failed", reason: "request_rejected", retryable: false };
    }
  }
  return { status: "failed", reason: "temporarily_unavailable", retryable: true };
}

export function recordRefreshStep(progress: RefreshProgress, step: RefreshStep, outcome: RefreshStepOutcome, attempts: number) {
  // Each completed batch is durable on its documents, so forward progress replenishes the
  // transient-error budget and can continue through arbitrarily large corpora.
  if (outcome.status === "skipped" && outcome.reason === "batch_pending") attempts = 0;
  const retryable = "retryable" in outcome && outcome.retryable && attempts < MAX_ATTEMPTS;
  progress.steps[step] = {
    attempts,
    outcome: "retryable" in outcome ? { ...outcome, retryable } : outcome,
    ...(retryable ? { retryAt: Date.now() + REFRESH_RETRY_SECONDS * 1000 * 2 ** Math.max(0, attempts - 1) } : {}),
  };
}

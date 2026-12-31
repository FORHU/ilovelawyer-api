import AiGenerationJobRepo from "../repositories/ai-generation-job.repository";
import { RefreshOutcome, RefreshProgress, RefreshStep, RefreshStepOutcome } from "../types/case-refresh";
import { classifyRefreshError, incomplete, recordRefreshStep, recordStepKey, recordStepRan, stepsFor, unmetPrerequisites } from "../utils/case-refresh-progress";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";
import { assertCaseRefreshCurrent } from "./case-refresh-write";

export type RefreshOperation = [RefreshStep, () => Promise<RefreshStepOutcome | void>];

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}

export const missingInput: RefreshStepOutcome = { status: "skipped", reason: "missing_input" };

export default class CaseRefreshAttempt {
  private readonly steps: RefreshOutcome["steps"] = {};
  private writes = Promise.resolve();

  /** With `keyFor`, a step whose input key matches the one it last finished with is skipped as
   * unchanged (unless `skipUnchanged` is false: a full refresh the lawyer asked for), and each
   * finished step's key is kept for the next refresh. */
  constructor(
    private readonly caseId: string, private readonly workerId: string, private readonly progress: RefreshProgress,
    private readonly keys?: { keyFor: (step: RefreshStep) => string; skipUnchanged: boolean },
  ) {}

  async persist() {
    const snapshot = { ...this.progress, steps: { ...this.progress.steps } };
    this.writes = this.writes.then(async () => {
      if (!(await AiGenerationJobRepo.saveRefreshProgress(this.caseId, this.workerId, snapshot))) {
        throw new HttpError("The case refresh was superseded.", 409, "CASE_REFRESH_SUPERSEDED");
      }
    });
    await this.writes;
  }

  /** Runs a wave's steps side by side. With `lead`, that step starts first and the rest follow
   * `leadMs` later, or as soon as it settles if sooner (a step with nothing to do settles at
   * once): its call reaches OpenAI first and caches the prompt opening the rest share, instead of
   * all of them missing the cache together (Legal Terminal plan, change 11). */
  async wave(operations: RefreshOperation[], opts?: { lead?: RefreshStep; leadMs?: number }) {
    await assertCaseRefreshCurrent(this.caseId);
    const leadIndex = opts?.lead && (opts.leadMs ?? 0) > 0 ? operations.findIndex(([step]) => step === opts.lead) : -1;
    let headStart: Promise<void> = Promise.resolve();
    const runs: Promise<void>[] = [];
    if (leadIndex >= 0) {
      const [step, run] = operations[leadIndex];
      const lead = this.run(step, run);
      runs.push(lead);
      headStart = Promise.race([lead.then(() => undefined, () => undefined), delay(opts!.leadMs!)]);
    }
    operations.forEach(([step, run], i) => {
      if (i !== leadIndex) runs.push(headStart.then(() => this.run(step, run)));
    });
    // Wait for every sibling to settle even if persistence throws, so the outer lock does not
    // close while other steps still own work under it.
    const results = await Promise.allSettled(runs);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  private async run(step: RefreshStep, run: () => Promise<RefreshStepOutcome | void>) {
    if (!stepsFor(this.progress).includes(step)) return;
    const saved = this.progress.steps[step];
    if (saved && !incomplete(saved.outcome)) {
      this.steps[step] = saved.outcome.status === "succeeded" ? { status: "skipped", reason: "already_succeeded" } : saved.outcome;
      return;
    }
    if (saved && "retryable" in saved.outcome && !saved.outcome.retryable && !("prerequisites" in saved.outcome)) {
      this.steps[step] = saved.outcome;
      return;
    }

    const prerequisites = unmetPrerequisites(step, this.progress);
    if (prerequisites.length) {
      const upstream = prerequisites.map((dependency) => this.progress.steps[dependency]!.outcome);
      const failed = upstream.some((outcome) => outcome.status === "failed" || (outcome.status === "skipped" && outcome.reason === "prerequisite_failed"));
      const retryable = upstream.every((outcome) => "retryable" in outcome && outcome.retryable);
      const outcome: RefreshStepOutcome = { status: "skipped", reason: failed ? "prerequisite_failed" : "prerequisite_deferred", prerequisites, retryable };
      // Keep a prior attempt's own retry budget when this step also has an upstream blocker.
      this.progress.steps[step] = { ...saved, attempts: saved?.attempts ?? 0, outcome };
      this.steps[step] = outcome;
      await this.persist();
      return;
    }
    if (saved && (saved.retryAt ?? 0) > Date.now()) {
      this.steps[step] = saved.outcome;
      return;
    }
    // Keyed only now: the steps this one reads finished earlier in the refresh.
    const key = this.keys?.keyFor(step);
    if (key && this.keys!.skipUnchanged && this.progress.inputs?.[step] === key && this.progress.runs?.[step]) {
      const unchanged: RefreshStepOutcome = { status: "skipped", reason: "unchanged" };
      recordRefreshStep(this.progress, step, unchanged, saved?.attempts ?? 0);
      this.steps[step] = unchanged;
      await this.persist();
      return;
    }
    const attempts = (saved?.attempts ?? 0) + 1;
    // Reserve before spending. If the worker dies, redelivery cannot lose the bound.
    recordRefreshStep(this.progress, step, { status: "skipped", reason: "busy", retryable: true }, attempts);
    await this.persist();
    let outcome: RefreshStepOutcome;
    try {
      outcome = (await run()) ?? { status: "succeeded" };
    } catch (err) {
      if (err instanceof HttpError && err.code === "CASE_REFRESH_SUPERSEDED") throw err;
      outcome = classifyRefreshError(err);
      logger.warn("Case refresh step failed", { err, caseId: this.caseId, step });
    }
    recordRefreshStep(this.progress, step, outcome, attempts);
    this.steps[step] = this.progress.steps[step]!.outcome;
    if (key && !incomplete(this.steps[step]!)) recordStepKey(this.progress, step, key, this.steps[step]!);
    recordStepRan(this.progress, step, this.steps[step]!);
    await this.persist();
  }

  result() {
    const outcomes = Object.values(this.steps);
    const complete = outcomes.every((outcome) => !incomplete(outcome));
    const usable = Object.entries(this.steps).some(([step, outcome]) =>
      step !== "damagesRating" &&
      (outcome.status === "succeeded" || (outcome.status === "skipped" && ["already_succeeded", "preserved_edits", "unchanged"].includes(outcome.reason))),
    );
    return {
      outcome: { partial: !complete && usable, steps: this.steps } satisfies RefreshOutcome,
      complete,
      failed: !complete && !usable,
    };
  }
}

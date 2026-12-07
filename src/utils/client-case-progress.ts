import type { CaseQuestionsStatus } from "@prisma/client";
import type { QuestionPlan } from "./client-questions-plan";

/**
 * The client app's "N of 5 preparation steps" for a case card. Worked out from what the case
 * already holds, the same in every market, with no AI call, so the case list can show it for
 * every case at once. Not the lawyer readiness check (lawyer-readiness-jev.ts), which is
 * UK-worded and only runs when the client asks about a lawyer.
 */
export const PREPARATION_STEPS = ["story", "area", "place", "proof", "questions"] as const;
export type PreparationStep = (typeof PREPARATION_STEPS)[number];

/** What the case list knows about one case, beyond its own row. */
export interface ProgressFacts {
  notes: string | null;
  areaCount: number;
  /** The town or place the client gave, or the part of the UK. */
  place: string | null;
  documentCount: number;
  eventCount: number;
  /** Null when no Questions list has been written yet. */
  questions: { status: CaseQuestionsStatus; plan: QuestionPlan | null } | null;
  /** The most useful proof still missing (open, not filled, not waved off by the client). */
  topMissingEvidence: string | {id:string;label:string} | null;
}

export interface CaseProgress {
  done: number;
  total: number;
  steps: Record<PreparationStep, boolean>;
  /** What to do next: a missing piece of proof by name, else the first unfinished step. Null
   * when everything is done. The app words a step itself, in the client's language. */
  next: { kind: "evidence"; id?:string; label: string } | { kind: "step"; step: PreparationStep } | null;
  events: number;
  documents: number;
  /** Questions still to answer on the Questions list (follow-ups don't count). */
  questionsLeft: number;
}

function questionsLeft(questions: ProgressFacts["questions"]): number {
  if (!questions || questions.status !== "OPEN" || !questions.plan) return 0;
  return questions.plan.questions.filter((q) => q.status === "OPEN").length;
}

export function caseProgress(facts: ProgressFacts): CaseProgress {
  const left = questionsLeft(facts.questions);
  const steps: Record<PreparationStep, boolean> = {
    story: !!facts.notes?.trim(),
    area: facts.areaCount > 0,
    place: !!facts.place?.trim(),
    proof: facts.documentCount > 0,
    // Written and nothing left to answer. A list still being written (PLANNING) isn't done.
    questions: !!facts.questions && facts.questions.status !== "PLANNING" && left === 0,
  };
  const firstUndone = PREPARATION_STEPS.find((s) => !steps[s]);
  const next: CaseProgress["next"] = facts.topMissingEvidence
    ? { kind: "evidence", ...(typeof facts.topMissingEvidence === "string" ? {label:facts.topMissingEvidence} : facts.topMissingEvidence) }
    : firstUndone
      ? { kind: "step", step: firstUndone }
      : null;
  return {
    done: PREPARATION_STEPS.filter((s) => steps[s]).length,
    total: PREPARATION_STEPS.length,
    steps,
    next,
    events: facts.eventCount,
    documents: facts.documentCount,
    questionsLeft: left,
  };
}

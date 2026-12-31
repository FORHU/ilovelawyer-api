export const refreshDependencies = {
  contradictions: [],
  strategy: [],
  findings: [],
  witnessExtraction: [],
  damagesExtraction: [],
  reconstruction: [],
  reconstructionEvents: [],
  missingEvidence: [],
  reconstructionScenes: ["reconstruction", "strategy"],
  outlook: ["findings", "contradictions", "strategy"],
  damagesRating: ["damagesExtraction"],
  witnessScoring: ["witnessExtraction", "contradictions", "strategy"],
  theory: ["findings"],
  mindMap: ["findings", "strategy"],
  // Law & Precedent's authorities are pinned to the legal issues (CaseAuthorityAiSvc).
  lawPrecedent: ["findings"],
  redTeam: ["findings", "contradictions", "witnessScoring", "damagesRating"],
  audioOverview: ["findings", "strategy", "mindMap"],
} as const;

export type RefreshStep = keyof typeof refreshDependencies;
export const refreshSteps = Object.keys(refreshDependencies) as RefreshStep[];

export type RefreshStepOutcome =
  | { status: "succeeded" }
  | { status: "skipped"; reason: "missing_input" | "no_pending_documents" | "preserved_edits" | "unchanged" | "disabled" | "already_succeeded" }
  | { status: "skipped"; reason: "prerequisite_failed" | "prerequisite_deferred"; prerequisites: RefreshStep[]; retryable: boolean }
  | { status: "skipped"; reason: "busy" | "batch_pending" | "documents_pending"; retryable: boolean }
  | { status: "failed"; reason: "unsupported" | "invalid_output" | "temporarily_unavailable" | "request_rejected" | "documents_failed"; retryable: boolean };

export interface RefreshOutcome {
  partial: boolean;
  steps: Partial<Record<RefreshStep, RefreshStepOutcome>>;
}

export interface RefreshProgress {
  key: string;
  inputKey: string;
  mapKey: string;
  successfulKey?: string;
  mode: "full" | "maintenance";
  startedAt?: string;
  settled?: boolean;
  steps: Partial<Record<RefreshStep, { attempts: number; retryAt?: number; outcome: RefreshStepOutcome }>>;
  /** Each step's input key (refreshStepKey) when it last finished: a later refresh with the same
   * key skips the step as unchanged. Kept across refreshes and document changes. */
  inputs?: Partial<Record<RefreshStep, string>>;
  /** Each step's last finished run, which the steps that read its output put in their own key:
   * a new AI answer upstream reruns them even when the upstream input key is the same. */
  runs?: Partial<Record<RefreshStep, string>>;
  /** The edits key the last refresh used, and the stamp of edits and pane runs when it ended:
   * the next refresh reuses `used` only while the stamp still reads `end`, so a pane's own
   * Regenerate or a lawyer's edit since then reruns the steps that read other panes. */
  edits?: { used: string; end: string };
  /** When each step last succeeded (ISO time): kept across refreshes, so a step skipped as
   * unchanged keeps the time its pane's content was made. The app shows it as each pane's
   * "last updated" (Legal Terminal plan, change 8 follow-up). */
  ranAt?: Partial<Record<RefreshStep, string>>;
}

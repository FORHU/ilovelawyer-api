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
}

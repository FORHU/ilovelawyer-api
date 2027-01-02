/** `AiGenerationJob.kind` values — a const tuple rather than a Prisma enum so a new kind never
 * needs a migration, just a call site. Kept in one place so call sites can't typo a string. */
export const AI_GENERATION_KINDS = [
  "redTeam",
  "caseReconstruction",
  "caseRefresh",
  "contradictions",
  "caseStrategy",
  "caseStrategyRefresh",
  "caseFinding",
  // One findings panel's own "Regenerate" (CaseFindingAiSvc.regenerateCategory) — separate kinds
  // so only that panel shows it running.
  "weaknessRegenerate",
  "strengthRegenerate",
  "legalIssueRegenerate",
  "attackRegenerate",
  "defenseRegenerate",
  // Law & Precedent's own Regenerate: new authorities for the Legal Issues as they stand
  // (CaseFindingAiSvc.beginLawPrecedent), without redoing the issues.
  "lawPrecedentRegenerate",
  // A pane's own Regenerate that runs two steps in a row (read new documents, then score or
  // re-rate) — its own kind, so only that pane shows it running.
  "witnessRefresh",
  "damagesRefresh",
  "caseOutlook",
  "mindMap",
  "mindMapExpand",
  "caseMindMap",
  "audioOverviewScript",
  "citationExpand",
  "caseTheoryPropose",
  "theoryDiff",
  "caseReconstructionScenes",
  "caseReconstructionEvents",
  "timelineGenerate",
  "witnessScoring",
  "witnessExtract",
  "damagesExtract",
  "claimExtract",
  "citationGrounds",
  "missingEvidence",
  "crossExamination",
  // The client app's own Overview tab (ClientOverviewSvc) — a client-shaped job that runs only
  // the panes a client needs (key dates/timeline, helps/hurts, what to gather), never the full
  // caseRefresh pipeline. Never a PANE_REGENERATE_KINDS member: client cases have no Terminal.
  "clientOverview",
  // The client app's Intake tab (ClientIntakeSvc): one AI extraction of the case, chat and
  // documents into a traceable CaseIntake. Never a PANE_REGENERATE_KINDS member, same reason as
  // clientOverview.
  "clientIntake",
  // The KR client's Overview put into the language the app was switched to (ClientIntakeTranslationSvc).
  "clientIntakeTranslation",
  // Keyed by the run and language (`turnId:language`): an AI Reasoning run's steps put into the language the KR lawyer
  // app is switched to (TraceTranslationSvc).
  "traceTranslation",
  // Keyed by the case and language (`caseId:language`): a KR case's saved pane text put into the language the
  // lawyer app is switched to (CaseContentTranslationSvc, #963).
  "caseContentTranslation",
  // Keyed by the document: the note drafted on one of a client's files (ClientEvidenceSvc).
  "clientDocumentNote",
] as const;

export type AiGenerationKind = (typeof AI_GENERATION_KINDS)[number];

/** The kinds a Terminal pane's own Regenerate runs under (ADR 0018). A pane run and the case
 * analysis never overlap: while any of these is running, "Refresh analysis" waits
 * (AiGenerationLockSvc.assertNoPaneRunning), and while the analysis runs, every pane's route refuses
 * (assertAnalysisIdle). Some are also held by the analysis's own steps, which is why the check runs
 * before the analysis claims its lock, never during. */
export const PANE_REGENERATE_KINDS = [
  "caseOutlook",
  "caseStrategyRefresh",
  "timelineGenerate",
  "contradictions",
  "legalIssueRegenerate",
  "strengthRegenerate",
  "weaknessRegenerate",
  "attackRegenerate",
  "defenseRegenerate",
  "lawPrecedentRegenerate",
  "witnessRefresh",
  "damagesRefresh",
  "caseReconstruction",
  "caseTheoryPropose",
  "caseMindMap",
  "redTeam",
  "audioOverviewScript",
  "missingEvidence",
  "crossExamination",
] as const satisfies readonly AiGenerationKind[];

import express from "express";
import asyncHandler from "../utils/async-handler";
import requireConsent from "../middleware/require-consent.middleware";
import validSession from "../middleware/valid-session.middleware";
import requireLawyer from "../middleware/require-lawyer.middleware";
import { resolveOrganizationAllowingGuests } from "../middleware/resolve-organization.middleware";
import recordCaseItemDeletions from "../middleware/record-case-item-deletions.middleware";
import { accountSpendLimit } from "../middleware/account-spend-limit.middleware";
import CaseCtrl from "../controllers/case.controller";
import ClientRequestLawyerCtrl from "../controllers/client-request-lawyer.controller";
import CaseTerminalCtrl from "../controllers/case-terminal.controller";
import TraceCtrl from "../controllers/trace.controller";
import { withAppLanguage } from "../context/app-language";
import CaseEdgeCtrl from "../controllers/case-edge.controller";
import CaseMindMapCtrl from "../controllers/case-mind-map.controller";
import DraftingCtrl from "../controllers/drafting.controller";

const router = express.Router();

// Allows guests: a read-only share of a portfolio case reaches it here (see the middleware).
router.use(validSession, asyncHandler(requireLawyer), asyncHandler(resolveOrganizationAllowingGuests));
// Every DELETE /:caseId/... below lands in the security audit log as case.item_deleted.
router.use(recordCaseItemDeletions);
// An account that has used its AI allowance (AccountLimitsSvc) starts no new AI work on any of its
// cases; reads and deletes pass.
router.use(accountSpendLimit);
// The app's language (X-App-Language): AI runs started here write in it, and on a KR case the
// panes' saved text comes back in it (CaseContentTranslationSvc, #963). Other sites ignore it.
router.use(withAppLanguage);

router.post("/", asyncHandler(CaseCtrl.create));
router.get("/", asyncHandler(CaseCtrl.list));
router.get("/:id", asyncHandler(CaseCtrl.getById));
router.patch("/:id", asyncHandler(CaseCtrl.update));
router.delete("/:id", asyncHandler(CaseCtrl.delete));
router.post("/:id/opened", asyncHandler(CaseCtrl.markOpened));
router.post("/:id/archive", asyncHandler(CaseCtrl.archive));
router.post("/:id/unarchive", asyncHandler(CaseCtrl.unarchive));
router.post("/archive", asyncHandler(CaseCtrl.archiveMany));
router.post("/unarchive", asyncHandler(CaseCtrl.unarchiveMany));
router.delete("/", asyncHandler(CaseCtrl.deleteMany));

/**
 *  UI routes for user document management.
 *   1. Request a presigned URL for uploading a document to S3.
 *   2. Create case
 *   3. upload document to S3 using the presigned URL.
 *   4. Create a document record in the database after the file has been uploaded to S3.
 *
 * 
 */

router.post("/:caseId/documents", asyncHandler(CaseCtrl.handleCreateCaseWithDocument));
// A video's analysis status (VideoAnalysisSvc.statusForDocument), so the app can show it after a reload.
router.get("/:caseId/documents/:documentId/video-analysis", asyncHandler(CaseCtrl.videoAnalysisStatus));
// "Try again" on a failed video analysis (DEAD_LETTER only): puts it back on the queue.
router.post("/:caseId/documents/:documentId/video-analysis/retry", requireConsent("AI_PROCESSING"), asyncHandler(CaseCtrl.retryVideoAnalysis));
router.post("/:caseId/relevant-chunks", asyncHandler(CaseCtrl.relevantChunks));

router.get("/:caseId/snapshot", asyncHandler(CaseTerminalCtrl.snapshot));
router.post("/:caseId/refresh", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.refresh));
router.get("/:caseId/ai-jobs", asyncHandler(CaseTerminalCtrl.getAiJobStatuses));
router.get("/:caseId/ai-jobs/:kind", asyncHandler(CaseTerminalCtrl.getAiJobStatus));
router.get("/:caseId/change-summaries", asyncHandler(CaseTerminalCtrl.listChangeSummaries));
router.get("/:caseId/change-summaries/days", asyncHandler(CaseTerminalCtrl.listChangeSummaryDays));
router.get("/:caseId/change-summaries/:summaryId/edits-before", asyncHandler(CaseTerminalCtrl.listEditsBeforeRun));
router.get("/:caseId/manual-edits", asyncHandler(CaseTerminalCtrl.listManualEdits));
// "Draft a document" (PH lawyer features plan, feature 11): the templates, and a draft request,
// which runs as a chat turn in the case.
router.get("/:caseId/drafts/templates", asyncHandler(DraftingCtrl.templates));
router.post("/:caseId/drafts", requireConsent("AI_PROCESSING"), asyncHandler(DraftingCtrl.request));
router.get("/:caseId/ai-redactions", asyncHandler(CaseTerminalCtrl.listAiRedactions));

router.get("/:caseId/approved-handoff", asyncHandler(CaseTerminalCtrl.approvedHandoff));
router.get("/:caseId/client-conversation", asyncHandler(ClientRequestLawyerCtrl.clientConversation));
router.get("/:caseId/studio-evidence", asyncHandler(CaseTerminalCtrl.studioEvidence));
router.post("/:caseId/approved-handoff/retry", asyncHandler(CaseTerminalCtrl.approvedHandoff));
router.get("/:caseId/timeline", asyncHandler(CaseTerminalCtrl.listTimeline));
router.post("/:caseId/timeline", asyncHandler(CaseTerminalCtrl.createTimeline));
router.post("/:caseId/timeline/generate", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.generateTimeline));
router.get("/:caseId/mind-map", asyncHandler(CaseMindMapCtrl.get));
router.patch("/:caseId/mind-map", asyncHandler(CaseMindMapCtrl.edit));
router.post("/:caseId/mind-map/generate", requireConsent("AI_PROCESSING"), asyncHandler(CaseMindMapCtrl.generate));
router.post("/:caseId/mind-map/expand", asyncHandler(CaseMindMapCtrl.expand));
router.post("/:caseId/mind-map/revert", asyncHandler(CaseMindMapCtrl.revert));
router.patch("/:caseId/timeline/:id", asyncHandler(CaseTerminalCtrl.updateTimeline));
router.delete("/:caseId/timeline/:id", asyncHandler(CaseTerminalCtrl.deleteTimeline));

router.get("/:caseId/grounding-checks", asyncHandler(CaseTerminalCtrl.listGroundingChecks));
router.get("/:caseId/grounding-checks/:id", asyncHandler(CaseTerminalCtrl.getGroundingCheck));
router.get("/:caseId/risks", asyncHandler(CaseTerminalCtrl.listRisks));
router.post("/:caseId/risks", asyncHandler(CaseTerminalCtrl.createRisk));
router.patch("/:caseId/risks/:id", asyncHandler(CaseTerminalCtrl.updateRisk));
router.delete("/:caseId/risks/:id", asyncHandler(CaseTerminalCtrl.deleteRisk));

router.get("/:caseId/evidence", asyncHandler(CaseTerminalCtrl.evidence));
router.put("/:caseId/evidence/matrix/:documentId", asyncHandler(CaseTerminalCtrl.upsertMatrix));
router.post("/:caseId/evidence/matrix/:documentId/custody", asyncHandler(CaseTerminalCtrl.addCustodyEvent));
router.delete("/:caseId/evidence/matrix/:documentId/custody/:eventId", asyncHandler(CaseTerminalCtrl.deleteCustodyEvent));
router.post("/:caseId/evidence/contradictions/scan", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.scanContradictions));
router.patch("/:caseId/evidence/contradictions/:id", asyncHandler(CaseTerminalCtrl.updateContradiction));
router.post("/:caseId/evidence/missing/regenerate", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.regenerateMissingEvidence));
router.patch("/:caseId/evidence/missing/:id", asyncHandler(CaseTerminalCtrl.updateMissingEvidence));
router.get("/:caseId/evidence/traces/:documentId", asyncHandler(CaseTerminalCtrl.traces));

router.get("/:caseId/citations", asyncHandler(CaseTerminalCtrl.listCitations));
router.post("/:caseId/citations", asyncHandler(CaseTerminalCtrl.checkCitation));
router.patch("/:caseId/citations/:id", asyncHandler(CaseTerminalCtrl.updateCitation));
router.delete("/:caseId/citations/:id", asyncHandler(CaseTerminalCtrl.deleteCitation));
router.get("/:caseId/citation-map", asyncHandler(CaseTerminalCtrl.citationMap));
router.post("/:caseId/citation-grounds/map", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.mapCitationGrounds));
router.post("/:caseId/citation-grounds", asyncHandler(CaseTerminalCtrl.createCitationGround));
router.delete("/:caseId/citation-grounds/:id", asyncHandler(CaseTerminalCtrl.deleteCitationGround));

router.post("/:caseId/authorities", asyncHandler(CaseTerminalCtrl.createAuthority));
router.post("/:caseId/authorities/regenerate", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.regenerateLawPrecedent));
router.patch("/:caseId/authorities/:id", asyncHandler(CaseTerminalCtrl.updateAuthority));
router.delete("/:caseId/authorities/:id", asyncHandler(CaseTerminalCtrl.deleteAuthority));

router.get("/:caseId/graph-view", asyncHandler(CaseTerminalCtrl.graphView));

router.get("/:caseId/edges", asyncHandler(CaseEdgeCtrl.list));
router.post("/:caseId/edges", asyncHandler(CaseEdgeCtrl.create));
router.delete("/:caseId/edges/:id", asyncHandler(CaseEdgeCtrl.delete));

router.get("/:caseId/procedure", asyncHandler(CaseTerminalCtrl.procedure));
router.post("/:caseId/strategy/refresh", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.refreshStrategy));
router.post("/:caseId/procedure/deadlines", asyncHandler(CaseTerminalCtrl.createDeadline));
router.post("/:caseId/procedure/deadlines/recompute-stale", asyncHandler(CaseTerminalCtrl.recomputeStaleDeadlines));
router.post("/:caseId/procedure/deadlines/:deadlineId/confirm", asyncHandler(CaseTerminalCtrl.confirmDeadline));
router.post("/:caseId/procedure/deadlines/:deadlineId/recompute", asyncHandler(CaseTerminalCtrl.recomputeDeadline));
router.post("/:caseId/procedure/items", asyncHandler(CaseTerminalCtrl.createProcedureItem));
router.patch("/:caseId/procedure/items/:id", asyncHandler(CaseTerminalCtrl.updateProcedureItem));

router.get("/:caseId/team", asyncHandler(CaseTerminalCtrl.teamAudit));
router.get("/:caseId/access", asyncHandler(CaseTerminalCtrl.listAccess));
router.get("/:caseId/access/lookup", asyncHandler(CaseTerminalCtrl.lookupShareRecipient));
router.post("/:caseId/access", asyncHandler(CaseTerminalCtrl.grantAccess));
router.delete("/:caseId/access/:userId", asyncHandler(CaseTerminalCtrl.revokeAccess));
router.patch("/:caseId/confidential", asyncHandler(CaseTerminalCtrl.setConfidential));

router.get("/:caseId/findings", asyncHandler(CaseTerminalCtrl.listFindings));
router.post("/:caseId/findings", asyncHandler(CaseTerminalCtrl.createFinding));
router.post("/:caseId/findings/regenerate", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.regenerateFindings));
router.post("/:caseId/outlook/generate", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.generateOutlook));
router.patch("/:caseId/findings/:id", asyncHandler(CaseTerminalCtrl.updateFinding));
router.delete("/:caseId/findings/:id", asyncHandler(CaseTerminalCtrl.deleteFinding));
router.post("/:caseId/findings/:id/jev-check", asyncHandler(CaseTerminalCtrl.jevCheckFinding));

router.get("/:caseId/witnesses", asyncHandler(CaseTerminalCtrl.listWitnesses));
router.post("/:caseId/witnesses", asyncHandler(CaseTerminalCtrl.createWitness));
router.post("/:caseId/witnesses/score", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.scoreWitnesses));
router.post("/:caseId/witnesses/refresh", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.refreshWitnesses));
router.patch("/:caseId/witnesses/:id", asyncHandler(CaseTerminalCtrl.updateWitness));
router.patch("/:caseId/witnesses/:id/factors/:factor", asyncHandler(CaseTerminalCtrl.setWitnessFactor));
router.delete("/:caseId/witnesses/:id", asyncHandler(CaseTerminalCtrl.deleteWitness));
router.get("/:caseId/witnesses/:id/cross-examination", asyncHandler(CaseTerminalCtrl.listCrossExamination));
router.post("/:caseId/witnesses/:id/cross-examination", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.prepareCrossExamination));
router.patch("/:caseId/cross-examination/:id", asyncHandler(CaseTerminalCtrl.updateCrossExamQuestion));
router.delete("/:caseId/cross-examination/:id", asyncHandler(CaseTerminalCtrl.deleteCrossExamQuestion));

router.get("/:caseId/damages", asyncHandler(CaseTerminalCtrl.listDamages));
router.post("/:caseId/damages", asyncHandler(CaseTerminalCtrl.createDamage));
router.post("/:caseId/damages/propose", asyncHandler(CaseTerminalCtrl.proposeDamages));
router.post("/:caseId/damages/refresh", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.refreshDamages));
router.patch("/:caseId/damages/:id", asyncHandler(CaseTerminalCtrl.updateDamage));
router.post("/:caseId/damages/:id/accept", asyncHandler(CaseTerminalCtrl.acceptDamage));
router.delete("/:caseId/damages/:id", asyncHandler(CaseTerminalCtrl.deleteDamage));

router.get("/:caseId/claims", asyncHandler(CaseTerminalCtrl.listClaims));
router.post("/:caseId/claims/extract", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.extractClaims));
router.post("/:caseId/claims", asyncHandler(CaseTerminalCtrl.createClaim));
router.patch("/:caseId/claims/:id", asyncHandler(CaseTerminalCtrl.updateClaim));
router.delete("/:caseId/claims/:id", asyncHandler(CaseTerminalCtrl.deleteClaim));

router.get("/:caseId/reconstruction", asyncHandler(CaseTerminalCtrl.getReconstruction));
router.post("/:caseId/reconstruction/generate", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.generateReconstruction));
router.patch("/:caseId/reconstruction", asyncHandler(CaseTerminalCtrl.updateReconstruction));
router.post("/:caseId/reconstruction/scenes", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.generateReconstructionScenes));
router.post("/:caseId/reconstruction/events", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.generateReconstructionEvents));

router.get("/:caseId/red-team", asyncHandler(CaseTerminalCtrl.getRedTeam));
router.post("/:caseId/red-team/generate", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.generateRedTeam));

router.get("/:caseId/export", asyncHandler(CaseTerminalCtrl.exportBrief));
router.get("/:caseId/export/history", asyncHandler(CaseTerminalCtrl.exportBriefHistory));
router.get("/:caseId/audio-overview/history", asyncHandler(CaseTerminalCtrl.audioOverviewHistory));
router.get("/:caseId/audio-overview/latest", asyncHandler(CaseTerminalCtrl.latestAudioOverview));
router.patch("/:caseId/audio-overview/language", asyncHandler(CaseTerminalCtrl.setAudioOverviewLanguage));
router.post("/:caseId/audio-overview/generate", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.generateAudioOverview));
router.post("/:caseId/audio-overview/:overviewId/recording", asyncHandler(CaseTerminalCtrl.retryAudioOverviewRecording));
router.get("/:caseId/decisions", asyncHandler(CaseTerminalCtrl.listDecisions));
// Explanation (XAI) trace — what the AI did to answer each turn, for the Terminal trace pane
router.get("/:caseId/trace/turns", asyncHandler(TraceCtrl.listTurns));
router.get("/:caseId/trace/turns/:turnId", asyncHandler(TraceCtrl.listTurnEvents));
router.post("/:caseId/decisions/:id/dispute", asyncHandler(CaseTerminalCtrl.disputeDecision));
router.post("/:caseId/decisions/:id/reactivate", asyncHandler(CaseTerminalCtrl.reactivateDecision));

router.get("/:caseId/theories", asyncHandler(CaseTerminalCtrl.listTheories));
router.post("/:caseId/theories", asyncHandler(CaseTerminalCtrl.createTheory));
router.post("/:caseId/theories/propose", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.proposeTheory));
router.get("/:caseId/theories/diff", asyncHandler(CaseTerminalCtrl.getTheoryDiff));
router.post("/:caseId/theories/diff", requireConsent("AI_PROCESSING"), asyncHandler(CaseTerminalCtrl.generateTheoryDiff));
router.patch("/:caseId/theories/:id", asyncHandler(CaseTerminalCtrl.updateTheory));
router.delete("/:caseId/theories/:id", asyncHandler(CaseTerminalCtrl.deleteTheory));
router.post("/:caseId/theories/:id/publish", asyncHandler(CaseTerminalCtrl.publishTheory));
router.post("/:caseId/theories/:id/retire", asyncHandler(CaseTerminalCtrl.retireTheory));
router.post("/:caseId/theories/:id/fork", asyncHandler(CaseTerminalCtrl.forkTheory));
router.post("/:caseId/theories/:id/claims", asyncHandler(CaseTerminalCtrl.addTheoryClaim));
router.post("/:caseId/theories/:id/assumptions", asyncHandler(CaseTerminalCtrl.addTheoryAssumption));
router.post("/:caseId/theories/:id/open-questions", asyncHandler(CaseTerminalCtrl.addTheoryOpenQuestion));
router.patch("/:caseId/theories/:id/claims/:itemId", asyncHandler(CaseTerminalCtrl.updateTheoryClaim));
router.delete("/:caseId/theories/:id/claims/:itemId", asyncHandler(CaseTerminalCtrl.deleteTheoryClaim));
router.patch("/:caseId/theories/:id/assumptions/:itemId", asyncHandler(CaseTerminalCtrl.updateTheoryAssumption));
router.delete("/:caseId/theories/:id/assumptions/:itemId", asyncHandler(CaseTerminalCtrl.deleteTheoryAssumption));
router.patch("/:caseId/theories/:id/open-questions/:itemId", asyncHandler(CaseTerminalCtrl.updateTheoryOpenQuestion));
router.delete("/:caseId/theories/:id/open-questions/:itemId", asyncHandler(CaseTerminalCtrl.deleteTheoryOpenQuestion));

router.get("/:caseId/annotations", asyncHandler(CaseTerminalCtrl.listAnnotations));
router.post("/:caseId/annotations", asyncHandler(CaseTerminalCtrl.createAnnotation));
router.post("/:caseId/annotations/:id/resolve", asyncHandler(CaseTerminalCtrl.resolveAnnotation));
router.post("/:caseId/annotations/:id/reopen", asyncHandler(CaseTerminalCtrl.reopenAnnotation));

export default router;

import { Request, Response } from "express";
import { workspaceOf } from "../utils/workspace";
import { approvedHandoff } from "../markets/kr/approved-handoff";
import EngagementEvidenceSvc from "../services/engagement-evidence.service";
import { studioOutlookEnabled } from "../utils/engagement-evidence-policy";
import { studioEvidencePageSchema } from "../validation/client-request.validation";
import CaseSnapshotSvc from "../services/case-snapshot.service";
import CaseContentTranslationSvc from "../services/case-content-translation.service";
import CaseTimelineSvc from "../services/case-timeline.service";
import CaseRiskSvc from "../services/case-risk.service";
import CaseRefreshSvc from "../services/case-refresh.service";
import CaseChangeSvc from "../services/case-change.service";
import CaseManualEditSvc from "../services/case-manual-edit.service";
import AiRedactionSvc from "../services/ai-redaction.service";
import EvidenceIntelligenceSvc from "../services/evidence-intelligence.service";
import MissingEvidenceAiSvc from "../services/missing-evidence-ai.service";
import CrossExaminationSvc from "../services/cross-examination.service";
import CitationCheckSvc from "../services/citation-check.service";
import CaseAuthoritySvc from "../services/case-authority.service";
import GroundingVerifierSvc from "../services/grounding-verifier.service";
import CitationMapSvc from "../services/citation-map.service";
import UkCitationMapSvc from "../services/uk-citation-map.service";
import ProceduralDeadlineSvc from "../services/procedural-deadline.service";
import CaseStrategySvc from "../services/case-strategy.service";
import OrganizationSvc from "../services/organization.service";
import CaseFindingSvc from "../services/case-finding.service";
import FindingJevSvc from "../services/finding-jev.service";
import ClaimExtractSvc from "../services/claim-extract.service";
import CitationGroundSvc from "../services/citation-ground.service";
import WitnessSvc from "../services/witness.service";
import DamageClaimSvc from "../services/damage-claim.service";
import DamagesExtractSvc from "../services/damages-extract.service";
import CaseClaimSvc from "../services/case-claim.service";
import CaseReconstructionSvc from "../services/case-reconstruction.service";
import RedTeamSvc from "../services/red-team.service";
import WitnessScoringSvc from "../services/witness-scoring.service";
import AudioOverviewHistorySvc from "../services/audio-overview-history.service";
import AudioOverviewSvc from "../services/audio-overview.service";
import CaseBriefExportSvc, { CaseBriefFormat } from "../services/case-brief-export.service";
import DecisionRecordSvc from "../services/decision-record.service";
import CaseTheorySvc from "../services/case-theory.service";
import TheoryDiffSvc from "../services/theory-diff.service";
import AnnotationSvc from "../services/annotation.service";
import CaseGraphViewSvc, { GraphViewType } from "../services/case-graph-view.service";
import AiGenerationLockSvc from "../services/ai-generation-lock.service";
import AiGenerationQueue from "../queues/ai-generation.queue";
import CaseFindingAiSvc, { CATEGORY_REGENERATE_KIND, type RegenerableCategory } from "../services/case-finding-ai.service";
import CaseOutlookAiSvc from "../services/case-outlook-ai.service";
import { AI_GENERATION_KINDS, AiGenerationKind } from "../constants";
import HttpError from "../utils/http-error";
import { FindingCategory } from "@prisma/client";
import { getTenantContext } from "../utils/tenant-context";
import CaseAccess from "../utils/case-access";
import logger from "../utils/logger";
import {
  createTimelineSchema,
  updateTimelineSchema,
  createRiskSchema,
  updateRiskSchema,
  upsertMatrixSchema,
  addCustodyEventSchema,
  checkCitationSchema,
  createAuthoritySchema,
  updateAuthoritySchema,
  updateCitationSchema,
  createDeadlineSchema,
  confirmDeadlineSchema,
  createProcedureItemSchema,
  updateProcedureItemSchema,
  grantAccessSchema,
  shareLookupSchema,
  setConfidentialSchema,
  listFindingsSchema,
  createFindingSchema,
  regenerateFindingsSchema,
  updateFindingSchema,
  createWitnessSchema,
  updateWitnessSchema,
  witnessFactorSchema,
  updateContradictionSchema,
  updateMissingEvidenceSchema,
  updateCrossExamQuestionSchema,
  createDamageSchema,
  updateDamageSchema,
  createClaimSchema,
  createCitationGroundSchema,
  updateClaimSchema,
  updateReconstructionSchema,
  graphViewSchema,
  exportBriefSchema,
  exportBriefHistorySchema,
  audioOverviewHistorySchema,
  setAudioOverviewLanguageSchema,
  listDecisionsSchema,
  disputeDecisionSchema,
  createTheorySchema,
  updateTheorySchema,
  addTheoryClaimSchema,
  updateTheoryClaimSchema,
  addTheoryAssumptionSchema,
  addTheoryOpenQuestionSchema,
  diffTheoriesSchema,
  getTheoryDiffSchema,
  listAnnotationsSchema,
  createAnnotationSchema,
} from "../validation/case-terminal.validation";
import { AnnotationKind, AnnotationTargetType, DecisionStatus } from "@prisma/client";

export default class CaseTerminalCtrl {
  static async snapshot(req: Request, res: Response) {
    const workspace = workspaceOf(req);
    const actor = workspace.guest ? undefined : { ...workspace, side: "LAWYER" as const };
    const result = await CaseSnapshotSvc.getCached(req.params.caseId, req.user.userId, actor);
    // On a KR case, in the app's language (X-App-Language): `translation` says when some lines aren't yet (#963).
    const shown = await CaseContentTranslationSvc.forApp(req.params.caseId, req.user.userId,
      await CaseAccess.resolveTenantCode(req.params.caseId).catch(() => null), result, actor);
    return res.set("Cache-Control", "private, no-store").status(200).json(shown);
  }

  /** Queued via AiGenerationQueue (SQS) rather than run inline — the refresh chains three
   * sequential Chat Wonder calls, previously all inside this request. beginQueued does the
   * fast synchronous part (access check + claiming the AiGenerationJob row) so a 403/409
   * still surfaces immediately; the Terminal's existing ai-jobs poll (useAiJobStatus) picks up
   * completion and auto-refreshes the snapshot without any frontend change. */
  static async refresh(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    await CaseRefreshSvc.beginQueued(caseId, userId);
    const status = await AiGenerationLockSvc.getStatus(caseId, "caseRefresh");
    // `{ "full": true }` reruns every step, unchanged ones included (and re-reads every document's
    // damages); without it a step whose input is unchanged since it last ran is skipped.
    const full = req.body?.full === true;
    AiGenerationQueue.enqueueLawyerAction({ kind: "caseRefresh", caseId, userId, caseRefreshStartedAt: status?.startedAt.toISOString(), ...(full && { caseRefreshFull: true }) });
    return res.status(202).json(AiGenerationLockSvc.serializeStatus(status));
  }

  /** GET /api/my-cases/:caseId/ai-jobs/:kind — polled by every case-scoped Generate/Refresh/
   * Scan button so a page load can tell "already running" from "idle" regardless of who
   * triggered it or when (see AiGenerationJob). Citation Map's PH/UK expand has its own
   * existing status endpoint instead (GET /api/law/:lawId/citations) — not scoped by caseId. */
  /** GET /api/my-cases/:caseId/ai-jobs?kinds=a,b — several kinds' statuses in one request, keyed by
   * kind (null where a kind never ran). The Terminal reads about 22 kinds on open. */
  static async getAiJobStatuses(req: Request, res: Response) {
    const asked = [...new Set(String(req.query.kinds ?? "").split(",").map((k) => k.trim()).filter(Boolean))];
    if (!asked.length) throw new HttpError("kinds is required", 400);
    // A kind this API doesn't know (a newer web build) reads as never run, so one unknown kind
    // can't fail the whole batch.
    const kinds = asked.filter((k): k is AiGenerationKind => (AI_GENERATION_KINDS as readonly string[]).includes(k));
    const rows = await AiGenerationLockSvc.getStatusesForCase(req.params.caseId, req.user.userId, kinds);
    return res.status(200).json(Object.fromEntries(asked.map((kind) => [kind, AiGenerationLockSvc.serializeStatus(rows[kind as AiGenerationKind] ?? null)])));
  }

  static async getAiJobStatus(req: Request, res: Response) {
    const kind = req.params.kind as string;
    if (!(AI_GENERATION_KINDS as readonly string[]).includes(kind)) {
      throw new HttpError(`Unknown AI generation kind: ${kind}`, 400);
    }
    const result = await AiGenerationLockSvc.getStatusForCase(req.params.caseId, req.user.userId, kind as AiGenerationKind);
    return res.status(200).json(AiGenerationLockSvc.serializeStatus(result));
  }

  /** The case's change summaries, newest first — what each analysis refresh changed. */
  static async listChangeSummaries(req: Request, res: Response) {
    const result = await CaseChangeSvc.list(req.params.caseId, req.user.userId, {
      limit: Number(req.query.limit) || undefined,
      day: req.query.day,
      tz: req.query.tz,
    });
    return res.status(200).json(result);
  }

  /** One day's editing sessions — lawyers' manual edits, grouped (`day` + the viewer's `tz`). */
  static async listManualEdits(req: Request, res: Response) {
    const result = await CaseManualEditSvc.sessionsOnDay(req.params.caseId, req.user.userId, req.query.day, req.query.tz);
    return res.status(200).json(result);
  }

  /** How many ID numbers were hidden before the case's text went to an AI model, per chat turn and
   * in total. Counts only. */
  static async listAiRedactions(req: Request, res: Response) {
    return res.status(200).json(await AiRedactionSvc.listForCase(req.params.caseId, req.user.userId));
  }

  /** The lawyers' edits made between the previous run and this one. */
  static async listEditsBeforeRun(req: Request, res: Response) {
    const result = await CaseManualEditSvc.beforeRun(req.params.caseId, req.user.userId, req.params.summaryId);
    return res.status(200).json(result);
  }

  /** The days the case has change summaries on, in the viewer's time zone (`tz`), newest first. */
  static async listChangeSummaryDays(req: Request, res: Response) {
    const result = await CaseChangeSvc.days(req.params.caseId, req.user.userId, req.query.tz);
    return res.status(200).json(result);
  }

  static async approvedHandoff(req: Request, res: Response) {
    const retry = req.method === "POST";
    if (retry && typeof req.body?.sourceId !== "string") throw new HttpError("A snapshot source ID is required", 400);
    return res.status(200).json(await approvedHandoff(req.params.caseId, req.user.userId, retry ? req.body.sourceId : undefined));
  }

  static async studioEvidence(req: Request, res: Response) {
    res.set("Cache-Control", "private, no-store");
    const workspace = workspaceOf(req);
    if (workspace.guest) throw new HttpError("Evidence not found", 404, "EVIDENCE_NOT_FOUND");
    const { error, value } = studioEvidencePageSchema.validate(req.query, { stripUnknown: true });
    if (error) throw new HttpError(error.message, 400);
    const { limit, cursor } = value;
    res.json(await EngagementEvidenceSvc.listForMatter({ ...workspace, side: "LAWYER" }, req.params.caseId, limit, cursor));
  }

  static async listTimeline(req: Request, res: Response) {
    const result = await CaseTimelineSvc.list(req.params.caseId, req.user.userId);
    return res.status(200).json(result);
  }

  static async createTimeline(req: Request, res: Response) {
    const { error, value } = createTimelineSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseTimelineSvc.create(req.params.caseId, req.user.userId, value);
    return res.status(201).json(result);
  }

  static async updateTimeline(req: Request, res: Response) {
    const { error, value } = updateTimelineSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseTimelineSvc.update(req.params.caseId, req.params.id, req.user.userId, value);
    return res.status(200).json(result);
  }

  static async deleteTimeline(req: Request, res: Response) {
    await CaseTimelineSvc.delete(req.params.caseId, req.params.id, req.user.userId);
    return res.status(204).send();
  }

  /** Verification panel: what the grounding verifier found across this case's answers. */
  static async listGroundingChecks(req: Request, res: Response) {
    const result = await GroundingVerifierSvc.listForCase(req.params.caseId, req.user.userId);
    return res.status(200).json(result);
  }

  static async getGroundingCheck(req: Request, res: Response) {
    const result = await GroundingVerifierSvc.getCheck(req.params.caseId, req.params.id, req.user.userId);
    if (!result) throw new HttpError("Grounding check not found", 404);
    return res.status(200).json(result);
  }

  /** Queued via AiGenerationQueue (SQS) — see refresh() above for why. Manual escape hatch for
   * the automatic post-upload timeline extraction (queues/case-post-extraction.ts) — runs the
   * same case-strategy pass, just without also re-running contradictions/case-finding.
   * Logs its own timestamp so a slow run can be diagnosed by diffing against the queue's own
   * "AI generation queue: job started"/"job finished" logs (queue wait) and
   * CaseStrategySvc's per-step timing logs (where inside the run the time actually went). */
  static async generateTimeline(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    logger.info("Timeline generate: requested", { caseId, userId });
    await CaseTimelineSvc.beginQueuedGenerate(caseId, userId);
    AiGenerationQueue.enqueueLawyerAction({ kind: "timelineGenerate", caseId, userId });
    const status = await AiGenerationLockSvc.getStatus(caseId, "timelineGenerate");
    return res.status(202).json(status);
  }

  /** Queued via AiGenerationQueue (SQS) — refreshes only the Case Strategy panel's pass (plan,
   * to-dos, key dates), so a lawyer whose panel is flagged stale doesn't pay for a full Refresh
   * analysis. Ticked to-dos survive (see planAiProcedureItems). */
  /** Queued via AiGenerationQueue — one findings panel's Regenerate (any of the five). Only that
   * category's AI rows are replaced; the panel follows its own job kind. */
  static async regenerateFindings(req: Request, res: Response) {
    const { error, value } = regenerateFindingsSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const { caseId } = req.params;
    const userId = req.user.userId;
    const kind = CATEGORY_REGENERATE_KIND[value.category as RegenerableCategory];
    await CaseFindingAiSvc.beginCategory(caseId, userId, value.category);
    AiGenerationQueue.enqueueLawyerAction({ kind, caseId, userId });
    const status = await AiGenerationLockSvc.getStatus(caseId, kind);
    return res.status(202).json(status);
  }

  /** POST /:caseId/authorities/regenerate — Law & Precedent's own Regenerate, on the Legal Issues
   * as they stand. 202 with the job's status; the pane follows it as "lawPrecedentRegenerate". */
  static async regenerateLawPrecedent(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    await CaseFindingAiSvc.beginLawPrecedent(caseId, userId);
    AiGenerationQueue.enqueueLawyerAction({ kind: "lawPrecedentRegenerate", caseId, userId });
    const status = await AiGenerationLockSvc.getStatus(caseId, "lawPrecedentRegenerate");
    return res.status(202).json(status);
  }

  static async refreshStrategy(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    await CaseStrategySvc.beginQueued(caseId, userId);
    AiGenerationQueue.enqueueLawyerAction({ kind: "caseStrategyRefresh", caseId, userId });
    const status = await AiGenerationLockSvc.getStatus(caseId, "caseStrategyRefresh");
    return res.status(202).json(status);
  }

  static async recomputeStaleDeadlines(req: Request, res: Response) {
    const result = await ProceduralDeadlineSvc.recomputeStale(req.params.caseId, req.user.userId);
    return res.status(200).json(result);
  }

  static async listRisks(req: Request, res: Response) {
    const result = await CaseRiskSvc.list(req.params.caseId, req.user.userId);
    return res.status(200).json(result);
  }

  static async createRisk(req: Request, res: Response) {
    const { error, value } = createRiskSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseRiskSvc.create(req.params.caseId, req.user.userId, value);
    return res.status(201).json(result);
  }

  static async updateRisk(req: Request, res: Response) {
    const { error, value } = updateRiskSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseRiskSvc.update(req.params.caseId, req.params.id, req.user.userId, value);
    return res.status(200).json(result);
  }

  static async deleteRisk(req: Request, res: Response) {
    await CaseRiskSvc.delete(req.params.caseId, req.params.id, req.user.userId);
    return res.status(204).send();
  }

  static async evidence(req: Request, res: Response) {
    const result = await EvidenceIntelligenceSvc.list(req.params.caseId, req.user.userId);
    return res.status(200).json(result);
  }

  static async upsertMatrix(req: Request, res: Response) {
    const { error, value } = upsertMatrixSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await EvidenceIntelligenceSvc.upsertMatrix(
      req.params.caseId,
      req.user.userId,
      req.params.documentId,
      value,
    );
    return res.status(200).json(result);
  }

  static async addCustodyEvent(req: Request, res: Response) {
    const { error, value } = addCustodyEventSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await EvidenceIntelligenceSvc.addCustodyEvent(
      req.params.caseId,
      req.user.userId,
      req.params.documentId,
      value,
    );
    return res.status(201).json(result);
  }

  static async deleteCustodyEvent(req: Request, res: Response) {
    await EvidenceIntelligenceSvc.deleteCustodyEvent(
      req.params.caseId,
      req.user.userId,
      req.params.documentId,
      req.params.eventId,
    );
    return res.status(204).send();
  }

  /** Queued via AiGenerationQueue (SQS) — a full-bundle scan outlasts an HTTP request. The panel
   * follows the "contradictions" job status and refreshes when it's DONE. */
  static async scanContradictions(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    await EvidenceIntelligenceSvc.beginQueuedScan(caseId, userId);
    AiGenerationQueue.enqueueLawyerAction({ kind: "contradictions", caseId, userId });
    const status = await AiGenerationLockSvc.getStatus(caseId, "contradictions");
    return res.status(202).json(status);
  }

  static async updateContradiction(req: Request, res: Response) {
    const { error, value } = updateContradictionSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await EvidenceIntelligenceSvc.updateContradiction(req.params.caseId, req.params.id, req.user.userId, value);
    return res.status(200).json(result);
  }

  /** The Missing Evidence pane's own Regenerate. Queued via AiGenerationQueue like the other
   * panes' — the pane follows the "missingEvidence" job status and refreshes when it's DONE. */
  static async regenerateMissingEvidence(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    await MissingEvidenceAiSvc.beginQueued(caseId, userId);
    AiGenerationQueue.enqueueLawyerAction({ kind: "missingEvidence", caseId, userId });
    const status = await AiGenerationLockSvc.getStatus(caseId, "missingEvidence");
    return res.status(202).json(status);
  }

  static async updateMissingEvidence(req: Request, res: Response) {
    const { error, value } = updateMissingEvidenceSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await MissingEvidenceAiSvc.update(req.params.caseId, req.params.id, req.user.userId, value);
    return res.status(200).json(result);
  }

  static async traces(req: Request, res: Response) {
    const result = await EvidenceIntelligenceSvc.traces(req.params.caseId, req.user.userId, req.params.documentId);
    return res.status(200).json(result);
  }

  static async listCitations(req: Request, res: Response) {
    const result = await CitationCheckSvc.list(req.params.caseId, req.user.userId);
    return res.status(200).json(result);
  }

  static async citationMap(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    await CaseAccess.loadAccessibleCase(caseId, userId);
    const tenantCode = await CaseAccess.resolveTenantCode(caseId);
    const seed =
      tenantCode === "KR" ? await CitationMapSvc.getKrSeed(caseId, userId)
        : tenantCode === "UK" ? await UkCitationMapSvc.getSeed(caseId, userId)
          : await CitationMapSvc.getSeed(caseId, userId);
    const grounds = await CitationGroundSvc.forSeed(caseId);
    return res.status(200).json({ ...seed, ...grounds });
  }

  /** Queued via AiGenerationQueue (SQS) — see refresh() above for why. */
  static async extractClaims(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    await ClaimExtractSvc.beginQueued(caseId, userId);
    AiGenerationQueue.enqueueLawyerAction({ kind: "claimExtract", caseId, userId });
    const status = await AiGenerationLockSvc.getStatus(caseId, "claimExtract");
    return res.status(202).json(status);
  }

  /** Queued via AiGenerationQueue (SQS) — see refresh() above for why. */
  static async mapCitationGrounds(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    await CitationGroundSvc.beginQueuedMap(caseId, userId);
    const status = await AiGenerationLockSvc.getStatus(caseId, "citationGrounds");
    AiGenerationQueue.enqueueLawyerAction({ kind: "citationGrounds", caseId, userId, citationGroundsStartedAt: status?.startedAt.toISOString() });
    return res.status(202).json(status);
  }

  static async createCitationGround(req: Request, res: Response) {
    const { error, value } = createCitationGroundSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CitationGroundSvc.createManual(req.params.caseId, req.user.userId, value);
    return res.status(201).json(result);
  }

  static async deleteCitationGround(req: Request, res: Response) {
    await CitationGroundSvc.delete(req.params.caseId, req.params.id, req.user.userId);
    return res.status(204).send();
  }

  static async checkCitation(req: Request, res: Response) {
    const { error, value } = checkCitationSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CitationCheckSvc.check(req.params.caseId, req.user.userId, value);
    return res.status(201).json(result);
  }

  static async createAuthority(req: Request, res: Response) {
    const { error, value } = createAuthoritySchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseAuthoritySvc.create(req.params.caseId, req.user.userId, value);
    return res.status(201).json(result);
  }

  static async updateAuthority(req: Request, res: Response) {
    const { error, value } = updateAuthoritySchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseAuthoritySvc.update(req.params.caseId, req.params.id, req.user.userId, value);
    return res.status(200).json(result);
  }

  static async deleteAuthority(req: Request, res: Response) {
    await CaseAuthoritySvc.delete(req.params.caseId, req.params.id, req.user.userId);
    return res.status(204).send();
  }

  static async updateCitation(req: Request, res: Response) {
    const { error, value } = updateCitationSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CitationCheckSvc.update(req.params.caseId, req.params.id, req.user.userId, value);
    return res.status(200).json(result);
  }

  static async deleteCitation(req: Request, res: Response) {
    await CitationCheckSvc.delete(req.params.caseId, req.params.id, req.user.userId);
    return res.status(204).send();
  }

  static async procedureRules(req: Request, res: Response) {
    const { tenantCode } = getTenantContext(req);
    return res.status(200).json(ProceduralDeadlineSvc.rules(tenantCode));
  }

  static async procedure(req: Request, res: Response) {
    const result = await ProceduralDeadlineSvc.list(req.params.caseId, req.user.userId);
    return res.status(200).json(result);
  }

  static async createDeadline(req: Request, res: Response) {
    const { error, value } = createDeadlineSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await ProceduralDeadlineSvc.create(req.params.caseId, req.user.userId, value);
    return res.status(201).json(result);
  }

  static async recomputeDeadline(req: Request, res: Response) {
    const result = await ProceduralDeadlineSvc.recompute(req.params.caseId, req.params.deadlineId, req.user.userId);
    return res.status(200).json(result);
  }

  static async confirmDeadline(req: Request, res: Response) {
    const { error, value } = confirmDeadlineSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await ProceduralDeadlineSvc.confirm(
      req.params.caseId,
      req.params.deadlineId,
      req.user.userId,
      value.confirmed,
      value.note,
    );
    return res.status(200).json(result);
  }

  static async createProcedureItem(req: Request, res: Response) {
    const { error, value } = createProcedureItemSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await ProceduralDeadlineSvc.createItem(req.params.caseId, req.user.userId, value);
    return res.status(201).json(result);
  }

  static async updateProcedureItem(req: Request, res: Response) {
    const { error, value } = updateProcedureItemSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await ProceduralDeadlineSvc.updateItem(req.params.caseId, req.params.id, req.user.userId, value);
    return res.status(200).json(result);
  }

  static async teamAudit(req: Request, res: Response) {
    const result = await OrganizationSvc.teamAudit(req.params.caseId, req.user.userId);
    return res.status(200).json(result);
  }

  static async grantAccess(req: Request, res: Response) {
    const { error, value } = grantAccessSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await OrganizationSvc.grantAccess(req.params.caseId, req.user.userId, value.userId, value.permission);
    return res.status(201).json(result);
  }

  static async listAccess(req: Request, res: Response) {
    const result = await OrganizationSvc.listAccess(req.params.caseId, req.user.userId);
    return res.status(200).json(result);
  }

  static async lookupShareRecipient(req: Request, res: Response) {
    const { error, value } = shareLookupSchema.validate(req.query);
    if (error) throw new HttpError(error.message, 400);
    const result = await OrganizationSvc.lookupShareRecipient(req.params.caseId, req.user.userId, value.email);
    return res.status(200).json(result);
  }

  static async setConfidential(req: Request, res: Response) {
    const { error, value } = setConfidentialSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await OrganizationSvc.setConfidential(req.params.caseId, req.user.userId, value.confidential);
    return res.status(200).json(result);
  }

  static async revokeAccess(req: Request, res: Response) {
    await OrganizationSvc.revokeAccess(req.params.caseId, req.user.userId, req.params.userId);
    return res.status(204).send();
  }

  static async listFindings(req: Request, res: Response) {
    const { error, value } = listFindingsSchema.validate(req.query);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseFindingSvc.list(req.params.caseId, req.user.userId, value.category as FindingCategory | undefined);
    return res.status(200).json(result);
  }

  static async createFinding(req: Request, res: Response) {
    const { error, value } = createFindingSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseFindingSvc.create(req.params.caseId, req.user.userId, value);
    return res.status(201).json(result);
  }

  static async updateFinding(req: Request, res: Response) {
    const { error, value } = updateFindingSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseFindingSvc.update(req.params.caseId, req.params.id, req.user.userId, value);
    return res.status(200).json(result);
  }

  static async jevCheckFinding(req: Request, res: Response) {
    const result = await FindingJevSvc.checkOne(req.params.caseId, req.params.id, req.user.userId);
    return res.status(200).json(result);
  }

  static async deleteFinding(req: Request, res: Response) {
    await CaseFindingSvc.delete(req.params.caseId, req.params.id, req.user.userId);
    return res.status(204).send();
  }

  static async listWitnesses(req: Request, res: Response) {
    const result = await WitnessSvc.list(req.params.caseId, req.user.userId);
    return res.status(200).json(result);
  }

  static async createWitness(req: Request, res: Response) {
    const { error, value } = createWitnessSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await WitnessSvc.create(req.params.caseId, req.user.userId, value);
    return res.status(201).json(result);
  }

  static async updateWitness(req: Request, res: Response) {
    const { error, value } = updateWitnessSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await WitnessSvc.update(req.params.caseId, req.params.id, req.user.userId, value);
    return res.status(200).json(result);
  }

  static async setWitnessFactor(req: Request, res: Response) {
    const { error, value } = witnessFactorSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await WitnessScoringSvc.setFactorOverride(
      req.params.caseId,
      req.params.id,
      req.user.userId,
      req.params.factor,
      value.answer,
      value.note,
    );
    return res.status(200).json(result);
  }

  /** Queued via AiGenerationQueue (SQS) — see refresh() above for why. */
  static async scoreWitnesses(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    await WitnessScoringSvc.beginQueued(caseId, userId);
    AiGenerationQueue.enqueueLawyerAction({ kind: "witnessScoring", caseId, userId });
    const status = await AiGenerationLockSvc.getStatus(caseId, "witnessScoring");
    return res.status(202).json(status);
  }

  static async listCrossExamination(req: Request, res: Response) {
    const result = await CrossExaminationSvc.list(req.params.caseId, req.params.id, req.user.userId);
    return res.status(200).json(result);
  }

  /** Queues a witness's cross-examination prep; the pane follows the "crossExamination" job status
   * and re-reads the questions when it's DONE. */
  static async prepareCrossExamination(req: Request, res: Response) {
    const { caseId, id: witnessId } = req.params;
    const userId = req.user.userId;
    await CrossExaminationSvc.beginQueued(caseId, witnessId, userId);
    AiGenerationQueue.enqueueLawyerAction({ kind: "crossExamination", caseId, userId, witnessId });
    const status = await AiGenerationLockSvc.getStatus(caseId, "crossExamination");
    return res.status(202).json(status);
  }

  static async updateCrossExamQuestion(req: Request, res: Response) {
    const { error, value } = updateCrossExamQuestionSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CrossExaminationSvc.update(req.params.caseId, req.params.id, req.user.userId, value);
    return res.status(200).json(result);
  }

  static async deleteCrossExamQuestion(req: Request, res: Response) {
    await CrossExaminationSvc.delete(req.params.caseId, req.params.id, req.user.userId);
    return res.status(204).send();
  }

  static async deleteWitness(req: Request, res: Response) {
    await WitnessSvc.delete(req.params.caseId, req.params.id, req.user.userId);
    return res.status(204).send();
  }

  static async listDamages(req: Request, res: Response) {
    const result = await DamageClaimSvc.list(req.params.caseId, req.user.userId);
    return res.status(200).json(result);
  }

  static async createDamage(req: Request, res: Response) {
    const { error, value } = createDamageSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await DamageClaimSvc.create(req.params.caseId, req.user.userId, value);
    return res.status(201).json(result);
  }

  static async updateDamage(req: Request, res: Response) {
    const { error, value } = updateDamageSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await DamageClaimSvc.update(req.params.caseId, req.params.id, req.user.userId, value);
    return res.status(200).json(result);
  }

  /** Queues a damages pass over every document of the case (DamagesExtractSvc.propose); the panel
   * follows ai-jobs/damagesExtract for completion. */
  static async proposeDamages(req: Request, res: Response) {
    const { caseId } = req.params;
    await DamagesExtractSvc.propose(caseId, req.user.userId);
    const status = await AiGenerationLockSvc.getStatus(caseId, "damagesExtract");
    return res.status(202).json(status);
  }

  /** Accepts an AI-proposed entry, so it counts in the total. */
  static async acceptDamage(req: Request, res: Response) {
    const result = await DamageClaimSvc.accept(req.params.caseId, req.params.id, req.user.userId);
    return res.status(200).json(result);
  }

  static async deleteDamage(req: Request, res: Response) {
    await DamageClaimSvc.delete(req.params.caseId, req.params.id, req.user.userId);
    return res.status(204).send();
  }

  static async listClaims(req: Request, res: Response) {
    const result = await CaseClaimSvc.list(req.params.caseId, req.user.userId);
    return res.status(200).json(result);
  }

  static async createClaim(req: Request, res: Response) {
    const { error, value } = createClaimSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseClaimSvc.create(req.params.caseId, req.user.userId, value);
    return res.status(201).json(result);
  }

  static async updateClaim(req: Request, res: Response) {
    const { error, value } = updateClaimSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseClaimSvc.update(req.params.caseId, req.params.id, req.user.userId, value);
    return res.status(200).json(result);
  }

  static async deleteClaim(req: Request, res: Response) {
    await CaseClaimSvc.delete(req.params.caseId, req.params.id, req.user.userId);
    return res.status(204).send();
  }

  static async getReconstruction(req: Request, res: Response) {
    const result = await CaseReconstructionSvc.get(req.params.caseId, req.user.userId);
    return res.status(200).json(result);
  }

  /** Queued via AiGenerationQueue (SQS) — see refresh() above for why. The automatic
   * post-upload generation in queues/case-post-extraction.ts is unaffected: it calls
   * CaseReconstructionSvc.generate() directly (synchronous), not this endpoint. */
  static async generateReconstruction(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    await CaseReconstructionSvc.beginQueued(caseId, userId);
    AiGenerationQueue.enqueueLawyerAction({ kind: "caseReconstruction", caseId, userId });
    const status = await AiGenerationLockSvc.getStatus(caseId, "caseReconstruction");
    return res.status(202).json(status);
  }

  static async updateReconstruction(req: Request, res: Response) {
    const { error, value } = updateReconstructionSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseReconstructionSvc.update(req.params.caseId, req.user.userId, value);
    return res.status(200).json(result);
  }

  /** Grounded Reconstruction Rung 1 (differentiation program, Phase 3). Queued via
   * AiGenerationQueue (SQS) — see refresh() above for why. */
  static async generateReconstructionScenes(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    await CaseReconstructionSvc.beginQueuedScenes(caseId, userId);
    AiGenerationQueue.enqueueLawyerAction({ kind: "caseReconstructionScenes", caseId, userId });
    const status = await AiGenerationLockSvc.getStatus(caseId, "caseReconstructionScenes");
    return res.status(202).json(status);
  }

  /** Dated event chain with Jev-checked statuses. Queued via AiGenerationQueue (SQS) — see
   * refresh() above for why. */
  static async generateReconstructionEvents(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    await CaseReconstructionSvc.beginQueuedEvents(caseId, userId);
    AiGenerationQueue.enqueueLawyerAction({ kind: "caseReconstructionEvents", caseId, userId });
    const status = await AiGenerationLockSvc.getStatus(caseId, "caseReconstructionEvents");
    return res.status(202).json(status);
  }

  /** GET /api/my-cases/:caseId/graph-view?view_type=timeline|witnesses|contradictions|issues —
   * a standardized {nodes, edges} projection of the case graph, one shared source for panels
   * that used to each slice CaseSnapshotSvc's payload independently. */
  static async graphView(req: Request, res: Response) {
    const { error, value } = graphViewSchema.validate(req.query);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseGraphViewSvc.get(req.params.caseId, req.user.userId, value.view_type as GraphViewType);
    // Witnesses and Legal Issues read this view: on a KR case, in the app's language as the snapshot is (#963).
    const shown = await CaseContentTranslationSvc.forGraphView(req.params.caseId,
      await CaseAccess.resolveTenantCode(req.params.caseId).catch(() => null), result);
    return res.set("Cache-Control", "private, no-store").status(200).json(shown);
  }

  static async getRedTeam(req: Request, res: Response) {
    const result = await RedTeamSvc.get(req.params.caseId, req.user.userId);
    return res.status(200).json(result);
  }

  /** Queued via AiGenerationQueue (SQS) — see refresh() above for why. */
  static async generateRedTeam(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    await RedTeamSvc.beginQueued(caseId, userId);
    AiGenerationQueue.enqueueLawyerAction({ kind: "redTeam", caseId, userId });
    const status = await AiGenerationLockSvc.getStatus(caseId, "redTeam");
    return res.status(202).json(status);
  }

  static async exportBrief(req: Request, res: Response) {
    const { error, value } = exportBriefSchema.validate(req.query);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseBriefExportSvc.export(req.params.caseId, req.user.userId, value.format as CaseBriefFormat);
    return res.status(200).json(result);
  }

  static async exportBriefHistory(req: Request, res: Response) {
    const { error, value } = exportBriefHistorySchema.validate(req.query);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseBriefExportSvc.listHistory(req.params.caseId, req.user.userId, {
      limit: value.limit,
      cursor: value.cursor,
    });
    return res.status(200).json(result);
  }

  static async audioOverviewHistory(req: Request, res: Response) {
    const { error, value } = audioOverviewHistorySchema.validate(req.query);
    if (error) throw new HttpError(error.message, 400);
    const result = await AudioOverviewHistorySvc.list(req.params.caseId, req.user.userId, {
      limit: value.limit,
      cursor: value.cursor,
    });
    return res.status(200).json(result);
  }

  /** A pane's own Regenerate for the four panes that had no single-pane action: Case Summary's
   * outlook, Witnesses (read + score), Damages (read + re-rate) and Audio Overview. Each claims its
   * lock before queueing, so a double click or a running case analysis is a 409 straight away. */
  static async generateOutlook(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    await CaseOutlookAiSvc.beginQueued(caseId, userId);
    const { organizationId, tenantCode, guest } = workspaceOf(req);
    AiGenerationQueue.enqueueLawyerAction({
      kind: "caseOutlookGenerate", caseId, userId,
      ...(!guest && studioOutlookEnabled(tenantCode) && { sharedOutlookWorkspace: { organizationId, tenantCode } }),
    });
    return res.status(202).json(await AiGenerationLockSvc.getStatus(caseId, "caseOutlook"));
  }

  static async refreshWitnesses(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    await WitnessScoringSvc.beginRefresh(caseId, userId);
    AiGenerationQueue.enqueueLawyerAction({ kind: "witnessRefresh", caseId, userId });
    return res.status(202).json(await AiGenerationLockSvc.getStatus(caseId, "witnessRefresh"));
  }

  static async refreshDamages(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    await DamagesExtractSvc.beginRefresh(caseId, userId);
    AiGenerationQueue.enqueueLawyerAction({ kind: "damagesRefresh", caseId, userId });
    return res.status(202).json(await AiGenerationLockSvc.getStatus(caseId, "damagesRefresh"));
  }

  static async generateAudioOverview(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    await AudioOverviewSvc.beginQueued(caseId, userId);
    AiGenerationQueue.enqueue({ kind: "audioOverviewGenerate", caseId, userId });
    return res.status(202).json(await AiGenerationLockSvc.getStatus(caseId, "audioOverviewScript"));
  }

  /** GET /:caseId/audio-overview/latest — the case's newest Audio Overview from either owner (the
   * case analysis's, or one asked for in chat/Studio), or null. The Terminal's Audio Overview pane
   * reads this instead of following the newest consultation. */
  static async latestAudioOverview(req: Request, res: Response) {
    const result = await AudioOverviewSvc.latest(req.params.caseId, req.user.userId, workspaceOf(req).tenantCode);
    return res.status(200).json(result);
  }

  static async setAudioOverviewLanguage(req: Request, res: Response) {
    const { error, value } = setAudioOverviewLanguageSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await AudioOverviewSvc.setLanguage(req.params.caseId, req.user.userId, value.audioOverviewLanguage);
    return res.status(200).json(result);
  }

  /** POST /:caseId/audio-overview/:overviewId/recording — records an overview whose recording
   * failed. 409 while it is being recorded or once it is. */
  static async retryAudioOverviewRecording(req: Request, res: Response) {
    const result = await AudioOverviewSvc.retryRecording(req.params.caseId, req.params.overviewId, req.user.userId);
    return res.status(202).json(result);
  }

  /** Decision Records (differentiation program, Phase 1) — see
   * docs/plans/differentiation-program.md Workstream A. Unlike every other panel above,
   * there is no generate/refresh action here: rows are promoted automatically by
   * ChatSvc.persistAssistantTurn whenever a legal turn on this case produces one. */
  static async listDecisions(req: Request, res: Response) {
    const { error, value } = listDecisionsSchema.validate(req.query);
    if (error) throw new HttpError(error.message, 400);
    const result = await DecisionRecordSvc.list(req.params.caseId, req.user.userId, value.status as DecisionStatus | undefined);
    return res.status(200).json(result);
  }

  static async disputeDecision(req: Request, res: Response) {
    const { error, value } = disputeDecisionSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await DecisionRecordSvc.dispute(req.params.caseId, req.params.id, req.user.userId, value.note);
    return res.status(200).json(result);
  }

  static async reactivateDecision(req: Request, res: Response) {
    const result = await DecisionRecordSvc.reactivate(req.params.caseId, req.params.id, req.user.userId);
    return res.status(200).json(result);
  }

  // ── Case Theories (differentiation program, Phase 2 — Workstream B) ──────────────────────

  static async listTheories(req: Request, res: Response) {
    const result = await CaseTheorySvc.list(req.params.caseId, req.user.userId);
    return res.status(200).json(result);
  }

  static async createTheory(req: Request, res: Response) {
    const { error, value } = createTheorySchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseTheorySvc.create(req.params.caseId, req.user.userId, value);
    return res.status(201).json(result);
  }

  static async updateTheory(req: Request, res: Response) {
    const { error, value } = updateTheorySchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseTheorySvc.update(req.params.caseId, req.params.id, req.user.userId, value);
    return res.status(200).json(result);
  }

  static async publishTheory(req: Request, res: Response) {
    const result = await CaseTheorySvc.publish(req.params.caseId, req.params.id, req.user.userId);
    return res.status(200).json(result);
  }

  static async retireTheory(req: Request, res: Response) {
    const result = await CaseTheorySvc.retire(req.params.caseId, req.params.id, req.user.userId);
    return res.status(200).json(result);
  }

  static async deleteTheory(req: Request, res: Response) {
    await CaseTheorySvc.remove(req.params.caseId, req.params.id, req.user.userId);
    return res.status(204).send();
  }

  static async forkTheory(req: Request, res: Response) {
    const result = await CaseTheorySvc.fork(req.params.caseId, req.params.id, req.user.userId);
    return res.status(201).json(result);
  }

  static async addTheoryClaim(req: Request, res: Response) {
    const { error, value } = addTheoryClaimSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseTheorySvc.addClaim(req.params.caseId, req.params.id, req.user.userId, value);
    return res.status(201).json(result);
  }

  static async addTheoryAssumption(req: Request, res: Response) {
    const { error, value } = addTheoryAssumptionSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseTheorySvc.addAssumption(req.params.caseId, req.params.id, req.user.userId, value.statement);
    return res.status(201).json(result);
  }

  static async addTheoryOpenQuestion(req: Request, res: Response) {
    const { error, value } = addTheoryOpenQuestionSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await CaseTheorySvc.addOpenQuestion(req.params.caseId, req.params.id, req.user.userId, value.question);
    return res.status(201).json(result);
  }

  static async updateTheoryClaim(req: Request, res: Response) {
    const { error, value } = updateTheoryClaimSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const { caseId, id, itemId } = req.params;
    const result = await CaseTheorySvc.updateClaim(caseId, id, itemId, req.user.userId, value);
    return res.status(200).json(result);
  }

  static async deleteTheoryClaim(req: Request, res: Response) {
    const { caseId, id, itemId } = req.params;
    await CaseTheorySvc.deleteClaim(caseId, id, itemId, req.user.userId);
    return res.status(204).send();
  }

  static async updateTheoryAssumption(req: Request, res: Response) {
    const { error, value } = addTheoryAssumptionSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const { caseId, id, itemId } = req.params;
    const result = await CaseTheorySvc.updateAssumption(caseId, id, itemId, req.user.userId, value.statement);
    return res.status(200).json(result);
  }

  static async deleteTheoryAssumption(req: Request, res: Response) {
    const { caseId, id, itemId } = req.params;
    await CaseTheorySvc.deleteAssumption(caseId, id, itemId, req.user.userId);
    return res.status(204).send();
  }

  static async updateTheoryOpenQuestion(req: Request, res: Response) {
    const { error, value } = addTheoryOpenQuestionSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const { caseId, id, itemId } = req.params;
    const result = await CaseTheorySvc.updateOpenQuestion(caseId, id, itemId, req.user.userId, value.question);
    return res.status(200).json(result);
  }

  static async deleteTheoryOpenQuestion(req: Request, res: Response) {
    const { caseId, id, itemId } = req.params;
    await CaseTheorySvc.deleteOpenQuestion(caseId, id, itemId, req.user.userId);
    return res.status(204).send();
  }

  /** Queued via AiGenerationQueue (SQS) — see refresh() above for why. */
  static async proposeTheory(req: Request, res: Response) {
    const { caseId } = req.params;
    const userId = req.user.userId;
    await CaseTheorySvc.beginQueuedPropose(caseId, userId);
    AiGenerationQueue.enqueueLawyerAction({ kind: "caseTheoryPropose", caseId, userId });
    const status = await AiGenerationLockSvc.getStatus(caseId, "caseTheoryPropose");
    return res.status(202).json(status);
  }

  static async getTheoryDiff(req: Request, res: Response) {
    const { error, value } = getTheoryDiffSchema.validate(req.query);
    if (error) throw new HttpError(error.message, 400);
    const result = await TheoryDiffSvc.get(req.params.caseId, req.user.userId, value.theoryAId, value.theoryBId);
    return res.status(200).json(result);
  }

  /** Queued via AiGenerationQueue (SQS) — see refresh() above for why. */
  static async generateTheoryDiff(req: Request, res: Response) {
    const { error, value } = diffTheoriesSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const { caseId } = req.params;
    const userId = req.user.userId;
    await TheoryDiffSvc.beginQueuedDiff(caseId, userId);
    AiGenerationQueue.enqueueLawyerAction({ kind: "theoryDiff", caseId, userId, theoryAId: value.theoryAId, theoryBId: value.theoryBId });
    const status = await AiGenerationLockSvc.getStatus(caseId, "theoryDiff");
    return res.status(202).json(status);
  }

  // ── Annotations (differentiation program, Phase 2 — Workstream B) ────────────────────────

  static async listAnnotations(req: Request, res: Response) {
    const { error, value } = listAnnotationsSchema.validate(req.query);
    if (error) throw new HttpError(error.message, 400);
    const result = await AnnotationSvc.list(
      req.params.caseId,
      req.user.userId,
      value.targetType as AnnotationTargetType | undefined,
      value.targetId as string | undefined,
    );
    return res.status(200).json(result);
  }

  static async createAnnotation(req: Request, res: Response) {
    const { error, value } = createAnnotationSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await AnnotationSvc.create(req.params.caseId, req.user.userId, {
      targetType: value.targetType as AnnotationTargetType,
      targetId: value.targetId,
      kind: (value.kind ?? "NOTE") as AnnotationKind,
      body: value.body,
    });
    return res.status(201).json(result);
  }

  static async resolveAnnotation(req: Request, res: Response) {
    const result = await AnnotationSvc.resolve(req.params.caseId, req.params.id, req.user.userId);
    return res.status(200).json(result);
  }

  static async reopenAnnotation(req: Request, res: Response) {
    const result = await AnnotationSvc.reopen(req.params.caseId, req.params.id, req.user.userId);
    return res.status(200).json(result);
  }
}

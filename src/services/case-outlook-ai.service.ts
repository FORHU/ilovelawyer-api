import { krAnalysisLocale } from "../legal/kr/prompts/output-language";
import { beforeChatWonderRetry } from "../utils/chat-wonder-retry";
import { assertCaseRefreshCurrent } from "./case-refresh-write";
import CaseChangeRun from "./case-change-run.service";
import { diffOutlook } from "../utils/case-change-delta";
import CaseAccess from "../utils/case-access";
import HttpError from "../utils/http-error";
import CaseRepo from "../repositories/case.repository";
import DocumentRepo from "../repositories/document.repository";
import CaseFindingRepo from "../repositories/case-finding.repository";
import CaseRiskRepo from "../repositories/case-risk.repository";
import EvidenceRepo from "../repositories/evidence.repository";
import ProceduralDeadlineRepo from "../repositories/procedural-deadline.repository";
import CaseOutlookRepo from "../repositories/case-outlook.repository";
import { callChatWonderRest, getChatWonderSessionId } from "../utils/chatWonder";
import { newTraceRun } from "./trace-collector.service";
import { getCaseOutlookPromptBuilder } from "../legal/prompt-registry";
import { applyOutlookGuards, parseCaseOutlook } from "../utils/case-outlook-parse";
import { buildFactExcerptPack, wrapExtractedText } from "../utils/case-document-excerpts";
import { computeCaseOutlookFingerprint } from "../utils/case-outlook-fingerprint";
import { OUTLOOK_LOW_CONFIDENCE_RISK_SEVERITIES, OUTLOOK_MIN_READY_DOCS } from "../constants";
import AiGenerationLockSvc from "./ai-generation-lock.service";
import logger from "../utils/logger";
import EngagementEvidenceSvc, { type EvidenceActor } from "./engagement-evidence.service";
import prisma from "../lib/prisma";
import { createHash } from "node:crypto";
import ConsentSvc from "./consent.service";

// Same prompt->chat-wonder->parse shape as CaseFindingAiSvc, but append-only: each successful run
// inserts a new CaseOutlook row, and a failed or unparseable run writes nothing, so the previous
// outlook stays current. Returns the case's current outlook (null if it has never had one).
export default class CaseOutlookAiSvc {
  static async generateFromDocuments(caseId: string, userId?: string, opts: { requireComplete?: boolean } = {}) {
    if (userId) await CaseAccess.assertCanEdit(caseId, userId);
    return AiGenerationLockSvc.run(caseId, "caseOutlook", () => CaseOutlookAiSvc.generateFromDocumentsInner(caseId, opts.requireComplete));
  }

  /** Case Summary's own Regenerate: claims the "caseOutlook" lock before the job is queued, so a
   * double click gets a 409 at once. Refused while the case analysis runs. */
  static async beginQueued(caseId: string, userId: string): Promise<void> {
    await CaseAccess.assertCanEdit(caseId, userId);
    await AiGenerationLockSvc.assertAnalysisIdle(caseId);
    await AiGenerationLockSvc.begin(caseId, "caseOutlook");
  }

  /** Run by AiGenerationQueue's worker after beginQueued claimed the lock. */
  static async runQueued(caseId: string, userId?: string, actor?: EvidenceActor): Promise<void> {
    if (actor) {
      await AiGenerationLockSvc.finishWith(caseId, "caseOutlook", async () => {
        await CaseAccess.assertCanEdit(caseId, actor.userId);
        await ConsentSvc.assertMayRunAi(actor.userId);
        await CaseOutlookAiSvc.generateFromDocumentsInner(caseId, true, actor);
      });
      return;
    }
    // The Case Summary pane's Regenerate: the "What changed" modal then describes this run (CaseChangeRun).
    await AiGenerationLockSvc.finishWith(caseId, "caseOutlook", () =>
      CaseChangeRun.regenerate(
        caseId,
        userId ?? null,
        "outlook",
        () => CaseOutlookRepo.latest(caseId),
        () => CaseOutlookAiSvc.generateFromDocumentsInner(caseId),
        (before, after) => diffOutlook(before, after),
      ),
    );
  }

  private static async generateFromDocumentsInner(caseId: string, requireComplete?: boolean, actor?: EvidenceActor) {
    const docs = await DocumentRepo.listAllByCase(caseId);
    const ready = docs.filter((d) => d.ragStatus === "READY").map((d) => ({ id: d.id, name: d.name }));
    const sharedSources = actor ? await EngagementEvidenceSvc.outlookSources(caseId, actor) : [];
    if (ready.length < 1 && !sharedSources.length) return CaseOutlookRepo.latest(caseId);

    const tenantCode = await CaseAccess.resolveTenantCode(caseId);
    const [caseRecord, ukJurisdiction, findings, risks, contradictions, deadlines] = await Promise.all([
      CaseRepo.findLanguage(caseId),
      tenantCode === "UK" ? CaseAccess.resolveUkJurisdiction(caseId) : Promise.resolve(null),
      CaseFindingRepo.list(caseId),
      CaseRiskRepo.list(caseId),
      EvidenceRepo.listContradictions(caseId),
      ProceduralDeadlineRepo.list(caseId),
    ]);
    const openRisks = risks.filter((r) => r.status === "OPEN");
    const replyLanguage = tenantCode === "KR" ? krAnalysisLocale(caseRecord?.language) : undefined;
    const language = replyLanguage ?? caseRecord?.language ?? "en";

    const ordinaryFingerprint = computeCaseOutlookFingerprint({ docs: ready, findings, openRisks, deadlines, language, tenantCode, ukJurisdiction });
    const grantIds = sharedSources.map(source => source.id);
    const scoped = actor && grantIds.length ? { actor, grantIds } : undefined;
    const current = scoped ? (await CaseOutlookRepo.visible(caseId, scoped.actor, 1))[0] : await CaseOutlookRepo.latest(caseId);
    if (!scoped && current?.inputFingerprint === ordinaryFingerprint) return current;

    const buildCaseOutlookPrompt = getCaseOutlookPromptBuilder(tenantCode);
    const pack = await buildFactExcerptPack(ready);
    const sourceNames = sharedSources.map(({ id, name }) => ({ id, name }));
    const sharedExcerpts = sharedSources.map(source => `[${source.id}]\n${source.text}`).join("\n\n");
    const prompt = `${buildCaseOutlookPrompt({
      docs: [...ready, ...sourceNames],
      findings,
      openRisks,
      contradictions,
      deadlines,
      language,
      ukJurisdiction,
    })}

${wrapExtractedText("Use only these excerpts and the attached case documents.", [pack.text, sharedExcerpts].filter(Boolean).join("\n\n"))}
`;
    const inputFingerprint = scoped ? createHash("sha256").update(JSON.stringify([prompt, grantIds, pack.chunkIds])).digest("hex") : ordinaryFingerprint;
    if (current?.inputFingerprint === inputFingerprint) return current;

    const grounding = { caseDocumentIds: ready.map((d) => d.id), caseDocumentChunkIds: pack.chunkIds };
    let payload: { response?: string; intermediate_response?: string };
    // One trace run for both attempts: a retry on a fresh session adds to the same entry in the AI Reasoning pane.
    const trace = scoped ? undefined : newTraceRun("caseOutlook", caseId);
    const generate = async () => {
      const sessionId = await getChatWonderSessionId();
      if (scoped) {
        await ConsentSvc.assertMayRunAi(scoped.actor.userId);
        await EngagementEvidenceSvc.assertOutlookVersionsAvailable(grantIds, scoped.actor);
        await prisma.$transaction(tx => EngagementEvidenceSvc.fenceOutlook(tx, caseId, scoped.actor, grantIds));
      }
      // Excerpts only (the prompt cites no law): no verify-and-refine round, no UK forced research call.
      return callChatWonderRest(prompt, sessionId, grounding, tenantCode, { trace, replyLanguage, skipLegalVerify: true });
    };
    try {
      payload = await generate();
    } catch (err) {
      await beforeChatWonderRetry(err);
      payload = await generate();
    }

    const text = String(payload.response || payload.intermediate_response || "");
    const parsed = parseCaseOutlook(text);
    logger.info("Chat Wonder case outlook reply", {
      caseId,
      readyCount: ready.length,
      chunkCount: pack.chunkIds.length,
      replyChars: text.length,
      band: parsed?.band ?? null,
      confidence: parsed?.confidence ?? null,
    });

    if (!parsed) {
      if (requireComplete) throw new HttpError("Chat Wonder returned no usable outlook", 502, "REFRESH_INVALID_OUTPUT");
      logger.warn("Case outlook: unusable reply, keeping the previous outlook", { caseId, replyChars: text.length });
      return current;
    }

    const guarded = applyOutlookGuards(parsed, {
      caseDocumentIds: [...docs.map((d) => d.id), ...grantIds],
      readyDocumentCount: ready.length + grantIds.length,
      openRiskSeverities: openRisks.map((r) => r.severity),
      minReadyDocs: OUTLOOK_MIN_READY_DOCS,
      lowConfidenceRiskSeverities: OUTLOOK_LOW_CONFIDENCE_RISK_SEVERITIES,
    });
    if (guarded.confidence !== parsed.confidence) {
      logger.info("Case outlook: confidence capped to LOW on thin evidence", { caseId, modelConfidence: parsed.confidence });
    }
    await assertCaseRefreshCurrent(caseId);
    if (scoped) {
      await ConsentSvc.assertMayRunAi(scoped.actor.userId);
      await EngagementEvidenceSvc.assertOutlookVersionsAvailable(grantIds, scoped.actor);
    }
    return CaseOutlookRepo.insert(caseId, guarded, inputFingerprint, scoped);
  }
}

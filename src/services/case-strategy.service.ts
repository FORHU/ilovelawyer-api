import { krCaseAnalysisLanguage } from "../utils/case-analysis-language";
import { PANE_FULL_TEXT_INLINE } from "../constants/chatWonder.constants";
import { assertCaseRefreshCurrent } from "./case-refresh-write";
import CaseChangeRun from "./case-change-run.service";
import CaseChangeReads from "./case-change-reads";
import { diffStrategy } from "../utils/case-change-delta";
import CaseAccess from "../utils/case-access";
import { docsForPrompt, excerptsWithHandles } from "../utils/case-document-handles";
import DocumentRepo from "../repositories/document.repository";
import ProceduralDeadlineRepo from "../repositories/procedural-deadline.repository";
import { getChatWonderSessionId, streamChatWonderMessage } from "../utils/chatWonder";
import { newTraceRun } from "./trace-collector.service";
import { getCaseStrategyPromptBuilder } from "../legal/prompt-registry";
import {
  extractCaseStrategy,
  attachKeyDateDocuments, oncePerEvent,
  attachItemSources,
  pickStrategy,
  strategyRetryBlocks,
  missingBlocksReminder,
  pickKeyDates,
  wrongLanguageKeyDates,
} from "../utils/case-strategy-parse";
import { buildFactExcerptPack, wrapExtractedText } from "../utils/case-document-excerpts";
import CaseTimelineSvc from "./case-timeline.service";
import AiGenerationLockSvc from "./ai-generation-lock.service";
import OrganizationRepo from "../repositories/organization.repository";
import { STRATEGY_GENERATED_ACTION } from "../utils/strategy-staleness";
import { checkStrategyItems, isCaseStrategyJevEnabled } from "../utils/case-strategy-jev";
import logger from "../utils/logger";
import HttpError from "../utils/http-error";
import { beforeChatWonderRetry } from "../utils/chat-wonder-retry";

export default class CaseStrategySvc {
  /** Fast half of a lawyer-triggered refresh of the Case Strategy panel — access check + claiming
   * the AiGenerationJob row — called from the controller before handing off to AiGenerationQueue
   * (SQS), same begin/runQueued split as Refresh analysis and Timeline generate. Refreshes only
   * this panel's pass (plan, to-dos, key dates), not contradictions/findings/outlook/map. */
  static async beginQueued(caseId: string, userId: string): Promise<void> {
    await CaseAccess.assertCanEdit(caseId, userId);
    await AiGenerationLockSvc.assertAnalysisIdle(caseId);
    await AiGenerationLockSvc.begin(caseId, "caseStrategyRefresh");
  }

  static async runQueued(caseId: string, userId: string): Promise<void> {
    // The "What changed" modal then describes this run (CaseChangeRun).
    await AiGenerationLockSvc.finishWith(caseId, "caseStrategyRefresh", () =>
      CaseChangeRun.regenerate(
        caseId,
        userId,
        "strategy",
        () => CaseChangeReads.strategy(caseId),
        async () => {
          await CaseStrategySvc.generateFromDocuments(caseId, userId);
        },
        (before, after) => diffStrategy(before, after),
      ),
    );
  }

  static async generateFromDocuments(caseId: string, userId?: string, opts: { requireComplete?: boolean } = {}) {
    if (userId) await CaseAccess.assertCanEdit(caseId, userId);
    return AiGenerationLockSvc.run(caseId, "caseStrategy", () => CaseStrategySvc.generateFromDocumentsInner(caseId, userId, opts.requireComplete));
  }

  /** Judges the plan's recommended-approach items against the case data (case-strategy-jev.ts) and
   * saves the verdicts. Awaited inside the generation lock so the panel's "done" poll sees them,
   * but a Jev failure never fails the generation — the plan is already saved. */
  private static async checkPlan(caseId: string, userId: string | undefined): Promise<void> {
    if (!isCaseStrategyJevEnabled() || !userId) return;
    try {
      const items = (await ProceduralDeadlineRepo.listProcedureItems(caseId)).filter((i) => i.kind === "STRATEGY");
      if (!items.length) return;
      // Dynamic: same circularity the mind map's Jev context avoids (snapshot -> repositories).
      const CaseMindMapSvc = (await import("./case-mind-map.service")).default;
      const context = await CaseMindMapSvc.jevContext(caseId, userId);
      const results = await checkStrategyItems(items.map((i) => ({ id: i.id, label: i.label })), context);
      const applied = await ProceduralDeadlineRepo.saveChecks(caseId, results);
      logger.info("Case strategy: Jev check done", { caseId, checked: results.length, applied });
    } catch (err) {
      logger.warn("Case strategy: Jev check failed", { err, caseId });
    }
  }

  private static async generateFromDocumentsInner(caseId: string, userId?: string, requireComplete?: boolean) {
    const tStart = Date.now();
    const tenantCode = await CaseAccess.resolveTenantCode(caseId);
    const ukJurisdiction = tenantCode === "UK" ? await CaseAccess.resolveUkJurisdiction(caseId) : null;
    const docs = await DocumentRepo.listAllByCase(caseId);
    const ready = docs.filter((d) => d.ragStatus === "READY").map((d) => ({ id: d.id, name: d.name }));
    if (ready.length < 1) return ProceduralDeadlineRepo.listProcedureItems(caseId);

    const buildCaseStrategyPrompt = getCaseStrategyPromptBuilder(tenantCode);
    const tPackStart = Date.now();
    const pack = await buildFactExcerptPack(ready);
    const packMs = Date.now() - tPackStart;
    // Documents are listed, and excerpts headed, by a short handle (D1, D2, …): a key date's
    // documentId is copied back far more reliably than a 36-character id, which the model garbles
    // often enough that most dates lost their source. resolveDocumentRef maps it back below.
    const replyLanguage = await krCaseAnalysisLanguage(caseId, tenantCode);
    const prompt = `${buildCaseStrategyPrompt(docsForPrompt(ready), ukJurisdiction, replyLanguage)}

${wrapExtractedText("Use only these excerpts and the attached case documents.", excerptsWithHandles(pack.text, ready))}
`;

    const grounding = { caseDocumentIds: ready.map((d) => d.id), caseDocumentChunkIds: pack.chunkIds, inlineFullText: PANE_FULL_TEXT_INLINE };
    // One trace run for both attempts: a retry on a fresh session adds to the same entry in the AI Reasoning pane.
    const trace = newTraceRun("caseStrategy", caseId, userId);
    let sessionId = await getChatWonderSessionId();
    let result: { content: string };
    const tCallStart = Date.now();
    let usedSessionRetry = false;
    try {
      result = await streamChatWonderMessage(sessionId, prompt, () => {}, undefined, grounding, undefined, tenantCode, undefined, undefined, replyLanguage, { skipLegalVerify: true, trace });
    } catch (err) {
      logger.warn("Chat Wonder case strategy: first call failed, retrying with a new session", {
        err,
        caseId,
        durationMs: Date.now() - tCallStart,
      });
      await beforeChatWonderRetry(err);
      usedSessionRetry = true;
      sessionId = await getChatWonderSessionId();
      result = await streamChatWonderMessage(sessionId, prompt, () => {}, undefined, grounding, undefined, tenantCode, undefined, undefined, replyLanguage, { skipLegalVerify: true, trace });
    }
    const callMs = Date.now() - tCallStart;
    logger.info("Chat Wonder case strategy: main call done", { caseId, durationMs: callMs, usedSessionRetry, packMs });

    const text = result.content;
    let parsed = extractCaseStrategy(text);

    // The model must produce three blocks in the same reply. If [DATES] came back missing, or the
    // plan ([STRATEGY]) came back missing, unreadable, or empty beside a list of to-dos, retry
    // once before giving up, rather than leaving the timeline stale or the Recommended approach
    // blank. Whatever the first reply did get right is kept, and the retry asks only for the
    // blocks that need it, so its reply is short. It is still a second round-trip, hence the
    // explicit timing.
    // A key date titled in another language than the one asked for (a KR case read in English
    // given Korean titles, ilovelawyer-api#920) counts as incomplete too: the titles go straight
    // onto the client's timeline.
    let datesRetryMs: number | null = null;
    const wrongLanguageDates = wrongLanguageKeyDates(parsed?.dates, replyLanguage);
    const retryBlocks = parsed ? strategyRetryBlocks(parsed, wrongLanguageDates) : [];
    if (parsed && retryBlocks.length) {
      logger.warn("Chat Wonder case strategy reply: incomplete, asking again for the missing blocks", {
        caseId,
        retryBlocks,
        datesMissing: parsed.dates === undefined,
        strategyMissing: parsed.strategy === undefined,
        strategyEmpty: parsed.strategy?.length === 0,
        wrongLanguageDates,
        replyLanguage,
      });
      const tRetryStart = Date.now();
      try {
        const retrySessionId = await getChatWonderSessionId();
        const retryResult = await streamChatWonderMessage(retrySessionId, `${prompt}${missingBlocksReminder(retryBlocks)}`, () => {}, undefined, grounding, undefined, tenantCode, undefined, undefined, replyLanguage, { skipLegalVerify: true, trace });
        const retryParsed = extractCaseStrategy(retryResult.content);
        if (retryParsed) {
          parsed = {
            strategy: pickStrategy(parsed.strategy, retryParsed.strategy),
            todos: parsed.todos ?? retryParsed.todos,
            dates: pickKeyDates(parsed.dates, retryParsed.dates, replyLanguage),
          };
        }
      } catch (err) {
        logger.warn("Chat Wonder case strategy: retry failed", { err, caseId, durationMs: Date.now() - tRetryStart });
      }
      datesRetryMs = Date.now() - tRetryStart;
    }

    logger.info("Chat Wonder case strategy reply", {
      caseId,
      readyCount: ready.length,
      chunkCount: pack.chunkIds.length,
      factChunkCount: pack.factCount,
      replyChars: text.length,
      strategyCount: parsed?.strategy?.length ?? null,
      todoCount: parsed?.todos?.length ?? null,
      dateCount: parsed?.dates?.length ?? null,
      packMs,
      callMs,
      datesRetryMs,
      totalMsSoFar: Date.now() - tStart,
    });

    if (requireComplete && parsed?.dates === undefined) {
      throw new HttpError("Chat Wonder returned an incomplete case strategy", 502, "REFRESH_INVALID_OUTPUT");
    }
    if (!parsed) return ProceduralDeadlineRepo.listProcedureItems(caseId);

    await assertCaseRefreshCurrent(caseId);
    // A list replaces the saved one only when it came back with items: a missing or empty plan
    // (even after the retry) leaves the current Recommended approach in place rather than
    // blanking it, and likewise for the to-dos.
    const strategy = attachItemSources(parsed.strategy ?? [], ready);
    const todos = attachItemSources(parsed.todos ?? [], ready);
    const kinds = [...(strategy.length ? ["STRATEGY"] : []), ...(todos.length ? ["TODO"] : [])];
    if (kinds.length) {
      const items = [
        ...strategy.map((item) => ({ kind: "STRATEGY", label: item.label, sourceLabel: item.sourceLabel })),
        ...todos.map((item) => ({ kind: "TODO", label: item.label, sourceLabel: item.sourceLabel })),
      ];
      await ProceduralDeadlineRepo.replaceAiProcedureItems(caseId, items, kinds);
    }
    if (!strategy.length) logger.warn("Chat Wonder case strategy: no plan items after retry, existing plan kept", { caseId });

    if (parsed.dates === undefined) {
      logger.warn("Chat Wonder case strategy: DATES block missing after retry, timeline left unchanged", { caseId });
    } else {
      if (parsed.dates.length === 0 && ready.length > 0) {
        logger.warn("Chat Wonder case strategy: DATES block parsed but empty", { caseId, readyCount: ready.length });
      }
      // Still in the wrong language after the retry: saved all the same, since a dated event from the
      // documents is worth more on the timeline than its title's language, and the next run titles it
      // again. Logged so it shows up.
      const stillWrong = wrongLanguageKeyDates(parsed.dates, replyLanguage);
      if (stillWrong) {
        logger.warn("Chat Wonder case strategy: key date titles not in the requested language", { caseId, replyLanguage, count: stillWrong, total: parsed.dates.length });
      }
      const attached = attachKeyDateDocuments(parsed.dates, ready);
      const dates = oncePerEvent(attached);
      const unsourced = attached.filter((d) => !d.documentId).length;
      if (unsourced) {
        logger.info("Chat Wonder case strategy: key dates with no matching document", {
          caseId,
          unsourced,
          total: attached.length,
          sample: parsed.dates.filter((d, i) => !attached[i]!.documentId).slice(0, 5).map((d) => d.documentId),
        });
      }
      const tWriteStart = Date.now();
      await assertCaseRefreshCurrent(caseId);
      await CaseTimelineSvc.replaceDocumentDates(caseId, ready.map((doc) => doc.id), dates, userId);
      logger.info("Chat Wonder case strategy: timeline write done", { caseId, durationMs: Date.now() - tWriteStart });
    }

    await CaseStrategySvc.checkPlan(caseId, userId);
    await OrganizationRepo.writeAudit({
      caseId,
      actorId: userId,
      action: STRATEGY_GENERATED_ACTION,
      payload: { strategy: strategy.length, todos: todos.length, dates: parsed.dates?.length ?? null },
    });
    logger.info("Chat Wonder case strategy: total", { caseId, totalMs: Date.now() - tStart });
    return ProceduralDeadlineRepo.listProcedureItems(caseId);
  }
}

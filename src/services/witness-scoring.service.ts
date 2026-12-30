import { krCaseAnalysisLanguage } from "../utils/case-analysis-language";
import { beforeChatWonderRetry } from "../utils/chat-wonder-retry";
import { assertCaseRefreshCurrent } from "./case-refresh-write";
import ManualEditLog from "./manual-edit-log.service";
import CaseChangeRun from "./case-change-run.service";
import CaseChangeReads from "./case-change-reads";
import { diffWitnesses } from "../utils/case-change-delta";
import CaseAccess from "../utils/case-access";
import CaseSnapshotSvc from "./case-snapshot.service";
import WitnessRepo from "../repositories/witness.repository";
import DocumentChunkRepo from "../repositories/document-chunk.repository";
import OrganizationRepo from "../repositories/organization.repository";
import AiGenerationLockSvc from "./ai-generation-lock.service";
import { getWitnessScoringPromptBuilder } from "../legal/prompt-registry";
import { getChatWonderSessionId, streamChatWonderMessage } from "../utils/chatWonder";
import { newTraceRun } from "./trace-collector.service";
import { extractWitnessFactors, quoteAppearsIn, type WitnessFactorRow } from "../utils/witness-scoring-parse";
import { FACTOR_KEYS, RUBRIC_VERSION, scoreWitness, type FactorKey } from "../utils/witness-rubric";
import { classifyWitnessWithJev, type JevFactors } from "../utils/witness-rubric-jev";
import { buildNeeds } from "../utils/witness-needs";
import { parseOverrides, resolveFactors, type FactorOverrides } from "../utils/witness-factor-resolve";
import { describeFactors, describeOverrides, parseStoredFactors, recomputeFromStored } from "../utils/witness-recompute";
import { RUBRIC } from "../utils/witness-rubric";
import CaseGraphSvc from "./case-graph.service";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";

const MAX_EXCERPT = 160;
// Per-document and total caps on the sponsored-document text sent to the model, so a witness
// with a very long affidavit (or a case with many sponsored documents) can't blow the prompt.
const MAX_DOC_CHARS = 4000;
const MAX_TOTAL_DOC_CHARS = 40000;
// What one witness's documents may contribute to another witness's Jev request (corroboration).
const MAX_OTHER_DOC_CHARS = 1500;

function formatDay(value?: string | Date | null): string {
  if (!value) return "undated";
  const date = typeof value === "string" ? new Date(value) : value;
  return Number.isNaN(date.getTime()) ? "undated" : date.toISOString().slice(0, 10);
}

function clip(text: string): string {
  return text.length > MAX_EXCERPT ? `${text.slice(0, MAX_EXCERPT)}…` : text;
}

/**
 * AI-proposed witness credibility. Writes only the ai* columns on Witness — never `status`,
 * `credibility` or `credibilityOverride` — so a lawyer's manual score/status always wins and
 * re-scoring can't overwrite it. Built entirely from CaseSnapshotSvc.get(), same as RedTeamSvc:
 * the model sees only what's already recorded on the case.
 */
export default class WitnessScoringSvc {
  /** Fast, synchronous half — access check, at least one witness, claim the job row. */
  static async beginQueued(caseId: string, userId: string): Promise<void> {
    await CaseAccess.assertCanEdit(caseId, userId);
    if ((await WitnessRepo.list(caseId)).length === 0) {
      throw new HttpError("Add at least one witness before scoring.", 400);
    }
    await AiGenerationLockSvc.begin(caseId, "witnessScoring");
  }

  /**
   * A lawyer sets, or clears, the answer to one rubric factor. No model is called: the score, band,
   * flags, suggested status and needs are rebuilt from the stored answers plus the overrides. A note
   * is required with an answer, and who and when are stamped here.
   */
  static async setFactorOverride(
    caseId: string,
    witnessId: string,
    userId: string,
    factor: string,
    answer: string | null,
    note: string,
  ) {
    await CaseAccess.assertCanEdit(caseId, userId);
    const key = FACTOR_KEYS.find((k) => k === factor);
    if (!key) throw new HttpError("Unknown factor.", 400);
    if (answer !== null && !Object.prototype.hasOwnProperty.call(RUBRIC[key].options, answer)) {
      throw new HttpError("That is not one of this factor's options.", 400);
    }
    if (answer !== null && !note.trim()) throw new HttpError("Add a note saying why.", 400);

    const witness = (await WitnessRepo.list(caseId)).find((w) => w.id === witnessId);
    if (!witness) throw new HttpError("Witness not found", 404);
    const stored = parseStoredFactors(witness.aiFactors);
    if (!stored) throw new HttpError("Score this witness first.", 400);

    const overrides: FactorOverrides = { ...(parseOverrides(witness.factorOverrides) ?? {}) };
    if (answer === null) delete overrides[key];
    else overrides[key] = { answer, note: note.trim(), by: userId, at: new Date().toISOString() };

    const tenantCode = await CaseAccess.resolveTenantCode(caseId);
    const language = (await krCaseAnalysisLanguage(caseId, tenantCode)) ?? "en";
    const next = recomputeFromStored(stored, overrides, witness.statementReceived, language);
    await WitnessRepo.saveRecompute(witnessId, caseId, {
      aiCredibility: next.aiCredibility,
      aiSuggestedStatus: next.aiSuggestedStatus,
      aiFactors: next.aiFactors,
      factorOverrides: Object.keys(overrides).length ? overrides : null,
    });
    await CaseGraphSvc.markStale(caseId, "WITNESS", witnessId, "Witness factor changed");
    await OrganizationRepo.writeAudit({
      caseId,
      actorId: userId,
      action: "witness.factor_override",
      payload: { id: witnessId, factor: key, answer },
    });
    await ManualEditLog.record(caseId, userId, {
      pane: "witnesses",
      kind: "witness",
      itemId: witnessId,
      action: "edited",
      label: witness.name,
      changes: [{ field: `factor_${key}`, from: parseOverrides(witness.factorOverrides)?.[key]?.answer ?? null, to: answer }],
    });
    return (await WitnessRepo.list(caseId)).find((w) => w.id === witnessId);
  }

  /** The analysis refresh's scoring step (CaseRefreshSvc), right after its witness extraction,
   * under the same "witnessScoring" lock the queued path uses. Only the ai* columns change, and a
   * lawyer's factor overrides are re-applied on top, so re-scoring on every refresh is safe. A
   * case with no witnesses is skipped. */
  static async scoreFromDocuments(caseId: string, userId: string): Promise<{ skipped: boolean }> {
    if ((await WitnessRepo.list(caseId)).length === 0) return { skipped: true };
    await AiGenerationLockSvc.run(caseId, "witnessScoring", () => WitnessScoringSvc.scoreInner(caseId, userId));
    return { skipped: false };
  }

  /** The Witnesses pane's own Regenerate: read new documents for witnesses, then score everyone —
   * the same two steps the case analysis runs, under the pane's own "witnessRefresh" kind. Refused
   * while the case analysis runs. */
  static async beginRefresh(caseId: string, userId: string): Promise<void> {
    await CaseAccess.assertCanEdit(caseId, userId);
    await AiGenerationLockSvc.assertAnalysisIdle(caseId);
    await AiGenerationLockSvc.begin(caseId, "witnessRefresh");
  }

  /** Run by AiGenerationQueue's worker after beginRefresh claimed the lock. A reading pass already
   * running (409) is left to finish on its own; scoring still runs on the witnesses there are. */
  static async runQueuedRefresh(caseId: string, userId: string): Promise<void> {
    // The "What changed" modal then describes this run (CaseChangeRun).
    await AiGenerationLockSvc.finishWith(caseId, "witnessRefresh", () =>
      CaseChangeRun.regenerate(
        caseId,
        userId,
        "witnesses",
        () => CaseChangeReads.witnesses(caseId),
        async () => {
          const WitnessExtractSvc = (await import("./witness-extract.service")).default;
          await WitnessExtractSvc.extractAllPending(caseId, userId).catch((err) => {
            if (err instanceof HttpError && err.statusCode === 409) return;
            throw err;
          });
          await WitnessScoringSvc.scoreFromDocuments(caseId, userId);
        },
        (before, after) => diffWitnesses(before, after),
      ),
    );
  }

  /** Run by AiGenerationQueue's worker after beginQueued has claimed the job row. */
  static async runQueued(caseId: string, userId: string): Promise<void> {
    await AiGenerationLockSvc.finishWith(caseId, "witnessScoring", () => WitnessScoringSvc.scoreInner(caseId, userId));
  }

  private static async scoreInner(caseId: string, userId: string) {
    const tenantCode = await CaseAccess.resolveTenantCode(caseId);
    const snapshot = await CaseSnapshotSvc.get(caseId, userId);
    if (snapshot.witnesses.length === 0) return;

    const docNameById = new Map(snapshot.documents.map((d) => [d.id, d.name]));
    const contradictions = snapshot.evidence.contradictions;

    // The documents each witness speaks to: those they sponsor in the evidence matrix, plus the one
    // an AI-found witness was extracted from. Without the latter, a witness WitnessExtractSvc found
    // in (say) their own interview had no text to score until a lawyer linked it by hand, so every
    // factor came back unanswered and the score was "not enough data".
    const docIdsByWitness = new Map(
      snapshot.witnesses.map((w) => {
        const ids = snapshot.evidence.matrix.filter((m) => m.sponsoringWitnessId === w.id).map((m) => m.documentId);
        if (w.sourceDocumentId && docNameById.has(w.sourceDocumentId)) ids.push(w.sourceDocumentId);
        return [w.id, [...new Set(ids)]];
      }),
    );
    const sponsoredDocIds = [...new Set([...docIdsByWitness.values()].flat())];
    const perDocChars = Math.max(
      500,
      Math.min(MAX_DOC_CHARS, Math.floor(MAX_TOTAL_DOC_CHARS / Math.max(1, sponsoredDocIds.length))),
    );
    const fullTexts = await DocumentChunkRepo.findFullTextsByDocuments(sponsoredDocIds, { maxCharsPerDocument: perDocChars });

    const witnesses = snapshot.witnesses.map((w) => ({
      id: w.id,
      name: w.name,
      role: w.role,
      summary: w.summary,
      statementReceived: w.statementReceived,
      sponsoredEvidence: (docIdsByWitness.get(w.id) ?? []).map((documentId) => ({
        name: docNameById.get(documentId) ?? "Unnamed document",
        // The source document has no matrix row, so no hearsay category yet — same as an unclassified row.
        hearsay:
          snapshot.evidence.matrix.find((m) => m.sponsoringWitnessId === w.id && m.documentId === documentId)?.hearsayCategory ??
          "NOT_APPLICABLE",
        excerpt: fullTexts.get(documentId)?.slice(0, perDocChars),
        contradictions: contradictions
          .filter((c) => c.leftDocumentId === documentId || c.rightDocumentId === documentId)
          .map((c) => `"${clip(c.leftExcerpt)}" vs "${clip(c.rightExcerpt)}"`),
      })),
    }));

    const buildPrompt = getWitnessScoringPromptBuilder(tenantCode);
    const replyLanguage = await krCaseAnalysisLanguage(caseId, tenantCode);
    const prompt = buildPrompt({
      caseName: snapshot.case.caseName,
      actionType: snapshot.case.actionType,
      jurisdiction: snapshot.case.jurisdiction,
      ukJurisdiction: snapshot.case.ukJurisdiction,
      witnesses,
      timeline: snapshot.timeline.map((t) => ({ title: t.title, occurredOn: t.occurredOn })),
    }, replyLanguage);

    // Streaming WS path, not the blocking REST call — same reason as RedTeamSvc (Cloudflare 524).
    // One trace run for both attempts: a retry on a fresh session adds to the same entry in the AI Reasoning pane.
    const trace = newTraceRun("witnessScoring", caseId, userId);
    let sessionId = await getChatWonderSessionId();
    let result: { content: string };
    try {
      result = await streamChatWonderMessage(sessionId, prompt, () => {}, undefined, undefined, undefined, tenantCode, undefined, undefined, replyLanguage, { skipLegalVerify: true, trace });
    } catch (err) {
      await beforeChatWonderRetry(err);
      sessionId = await getChatWonderSessionId();
      result = await streamChatWonderMessage(sessionId, prompt, () => {}, undefined, undefined, undefined, tenantCode, undefined, undefined, replyLanguage, { skipLegalVerify: true, trace });
    }

    const rows = extractWitnessFactors(result.content, new Set(witnesses.map((w) => w.id)));
    logger.info("Chat Wonder witness scoring reply", { caseId, rowCount: rows?.length ?? 0 });
    // Jev decides the answers; Chat Wonder supplies quotes, reasons and next steps. If Chat Wonder
    // returned nothing, Jev can still score, so this is not an error by itself.
    const rowById = new Map((rows ?? []).map((r) => [r.witnessId, r]));

    // Everything the model was shown, so a quoted passage can be checked against a real source.
    const corpus: { name: string; text: string }[] = [
      ...[...fullTexts].map(([id, text]) => ({ name: docNameById.get(id) ?? "Unnamed document", text })),
      ...contradictions.map((c) => ({ name: "Contradiction", text: `${c.leftExcerpt} ${c.rightExcerpt}` })),
      ...snapshot.timeline.map((t) => ({ name: "Timeline", text: t.title })),
    ];
    const checkQuote = (quote: string) => {
      const hit = corpus.find((c) => quoteAppearsIn(quote, c.text));
      return { verified: !!hit, documentName: hit?.name ?? null };
    };

    const stored = new Map((await WitnessRepo.list(caseId)).map((w) => [w.id, w]));
    const timeline = snapshot.timeline.map((t) => ({ date: formatDay(t.occurredOn), title: t.title }));

    const scoredAt = new Date();
    let savedCount = 0;
    await Promise.all(
      witnesses.map(async (w) => {
        const row: WitnessFactorRow | undefined = rowById.get(w.id);
        const emptyFactors = Object.fromEntries(
          FACTOR_KEYS.map((k) => [k, { answer: null, quote: null, document: null }]),
        ) as WitnessFactorRow["factors"];

        let jev: JevFactors | null = null;
        {
          try {
            jev = await classifyWitnessWithJev({
              witness: { name: w.name, role: w.role ?? null, summary: w.summary ?? null, statementReceived: w.statementReceived },
              sponsoredDocuments: w.sponsoredEvidence.map((e) => ({
                name: e.name,
                hearsay: e.hearsay,
                text: e.excerpt ?? null,
                contradictions: e.contradictions,
              })),
              otherWitnesses: witnesses
                .filter((o) => o.id !== w.id)
                .map((o) => ({
                  name: o.name,
                  documents: o.sponsoredEvidence.map((e) => ({ name: e.name, text: e.excerpt?.slice(0, MAX_OTHER_DOC_CHARS) ?? null })),
                })),
              timeline,
            });
          } catch (err) {
            logger.warn("Witness scoring: Jev failed, using Chat Wonder's answers", { err, witnessId: w.id });
          }
        }

        const overrides = parseOverrides(stored.get(w.id)?.factorOverrides);
        const { answers, audit } = resolveFactors(row?.factors ?? emptyFactors, jev, overrides, checkQuote);
        const rubric = scoreWitness(answers, w.statementReceived, replyLanguage ?? "en");
        const reasons = row?.reasons ?? [];
        const needs = buildNeeds({
          statementReceived: w.statementReceived,
          sponsoredDocumentCount: w.sponsoredEvidence.length,
          answers,
          aiNeeds: row?.needs ?? {},
          unsure: Object.fromEntries(FACTOR_KEYS.map((k) => [k, !!audit[k].lowConfidence && !audit[k].overriddenTo])),
          language: replyLanguage ?? "en",
        });
        // Rows are only written when there is something to show for the witness.
        if (!row && !jev) return;
        savedCount += 1;

        await assertCaseRefreshCurrent(caseId);
        await WitnessRepo.saveAiScore(w.id, caseId, {
          aiCredibility: rubric.score,
          aiRationale: reasons,
          aiSuggestedStatus: rubric.suggestedStatus,
          aiFactors: {
            factors: audit,
            earned: rubric.earned,
            assessable: rubric.assessable,
            band: rubric.band,
            flags: rubric.flags,
            insufficientReason: rubric.insufficientReason,
            needs,
            // Kept so a lawyer's factor override can rebuild the score and needs without a rescore.
            aiNeeds: row?.needs ?? {},
            sponsoredDocumentCount: w.sponsoredEvidence.length,
            reviewCount: FACTOR_KEYS.filter((k) => audit[k].lowConfidence && !audit[k].overriddenTo).length,
            overrideList: describeOverrides(overrides, replyLanguage ?? "en"),
            factorView: describeFactors(audit, overrides, replyLanguage ?? "en"),
          },
          aiRubricVersion: RUBRIC_VERSION,
          scoredAt,
        });
      }),
    );
    if (savedCount === 0) throw new HttpError("No witness could be scored", 502);
    await OrganizationRepo.writeAudit({
      caseId,
      actorId: userId,
      action: "witness.score",
      payload: { count: savedCount, rubricVersion: RUBRIC_VERSION },
    });
  }
}

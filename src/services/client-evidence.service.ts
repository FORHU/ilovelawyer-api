import { siteDay } from "../utils/client-site-day";
import ClientCaseSvc, { type ClientWorkspace } from "./client-case.service";
import { clientFolderCase, lockClientFolderCase, topLevelFolderFor } from "./client-document-folder.service";
import MissingEvidenceRepo from "../repositories/missing-evidence.repository";
import IntakeChatRepo from "../repositories/intake-chat.repository";
import CaseAreaSvc from "./case-area.service";
import { assertClientIntakeOpen } from "../constants/client-sites.constants";
import { caseDetailsBlock } from "../utils/client-intake-extract";
import { conversationLines, languageOf } from "../utils/client-questions-plan";
import { buildEvidencePrompt, buildNotePrompt, evidenceStateOf as stateOf, parseEvidenceReply, readFits, readNoteReply, type EvidenceState } from "../utils/client-evidence-plan";
import { isRecording } from "../utils/recording";
import prisma from "../lib/prisma";
import ConsentSvc from "./consent.service";
import AiGenerationLockSvc from "./ai-generation-lock.service";
import { reviewDocumentNote } from "./client-note-review.service";
import DocumentNoteRepo, { DRAFT_BATCH } from "../repositories/document-note.repository";
import ClientIntakeSvc from "./client-intake.service";
import { buildFactExcerptPack } from "../utils/case-document-excerpts";

/** How much of a document, and of the story, the note's prompt is given. */
const NOTE_CONTENT_MAX_CHARS = 3000;
const NOTE_STORY_MAX_CHARS = 1500;
/** At most this many batches of notes for the files already on a case when its suggestions are written. */
const START_BATCHES = 5;
import { callChatWonderRest, getChatWonderSessionId } from "../utils/chatWonder";
import CaseAccess from "../utils/case-access";
import { maskResidentNumbers } from "../utils/kr-resident-number";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";

export { evidenceStateOf as stateOf, type EvidenceState, type EvidenceSuggestionView } from "../utils/client-evidence-plan";

/**
 * The evidence step after the questions (the new-client flow, step 4): the proof a case would
 * benefit from, suggested from the client's story and answers with one Chat Wonder call. Saved as
 * the case's CaseMissingEvidence gaps under their own marker (CLIENT_INTAKE_EVIDENCE_NOTE), so the
 * lawyer analysis never replaces them, the lawyer sees what the client was asked for, and an upload
 * that carries one's id marks it filled (ClientCaseSvc.addDocument).
 *
 * The call counts toward the case's AI usage like the intake reading.
 */
export default class ClientEvidenceSvc {
  /** The old flat-folder move (PATCH documents/category), kept for the mobile app: puts the
   * documents in the case's top-level folder of that name (made for them if missing), or at the top
   * level for null. The category is set too, as the client's choice. The web app moves with
   * POST documents/move instead. */
  static async categorizeDocuments(workspace: ClientWorkspace, userId: string, caseId: string, ids: string[], value: string | null) {
    const category = value === null ? null : maskResidentNumbers(value.trim(), workspace.tenantCode);
    await prisma.$transaction(async (tx) => {
      await lockClientFolderCase(tx, workspace, caseId);
      const folderId = category ? await topLevelFolderFor(tx, caseId, category, userId) : null;
      // One transaction also covers selections larger than a page or the driver's bind limit.
      for (let offset = 0; offset < ids.length; offset += 1000) {
        const batch = ids.slice(offset, offset + 1000);
        const changed = await tx.document.updateMany({
          where: { id: { in: batch }, caseId, organizationId: workspace.id, status: "ACTIVE", case: clientFolderCase(workspace, caseId) },
          data: { category, clientCategorySet: true, folderId },
        });
        if (changed.count !== batch.length) throw new HttpError("Document not found", 404);
      }
    });
    return { count: ids.length, category };
  }

  /** The case's suggestions, without writing any: null when there are none yet. Never calls the AI. */
  static async read(workspace: ClientWorkspace, caseId: string): Promise<EvidenceState | null> {
    await ClientCaseSvc.load(workspace, caseId);
    const rows = await MissingEvidenceRepo.listClientIntake(caseId);
    return rows.length ? stateOf(rows) : null;
  }

  /** The case's suggestions, written the first time (one AI call), the same ones after. A call that
   * fails saves nothing, so the next start tries again; a reply with too few usable suggestions gets
   * the app's general ones. */
  static async start(workspace: ClientWorkspace, userId: string, caseId: string): Promise<EvidenceState> {
    assertClientIntakeOpen(workspace.tenantCode);
    const caseRow = await ClientCaseSvc.load(workspace, caseId);
    const existing = await MissingEvidenceRepo.listClientIntake(caseId);
    if (existing.length) return stateOf(existing);

    const messages = await IntakeChatRepo.listByCase(caseId);
    const language = languageOf(messages.find((m) => m.role === "user")?.content ?? "", workspace.tenantCode);
    const prompt = buildEvidencePrompt({
      tenantCode: workspace.tenantCode,
      caseDetails: caseDetailsBlock(
        {
          title: caseRow.caseName,
          caseAreas: (await CaseAreaSvc.refsOf(CaseAreaSvc.clientPicks(caseRow), workspace.tenantCode)).map((a) => a.name),
          ukJurisdiction: caseRow.ukJurisdiction,
          outsideUk: caseRow.outsideUk,
          where: caseRow.jurisdiction,
          side: caseRow.clientSide,
          notes: caseRow.notes,
        },
        caseRow.parties.map((p) => ({ name: p.name, designation: p.designation })),
        workspace.tenantCode === "UK",
      ),
      conversation: conversationLines(messages),
      documents: caseRow.documents.map((d) => d.name),
      today: siteDay(new Date(), workspace.tenantCode),
      language,
    });

    let reply: string;
    try {
      const answer = await callChatWonderRest(prompt, await getChatWonderSessionId(), undefined, workspace.tenantCode, {
        audience: "clients", usage: { feature: "clientEvidenceSuggest", userId, caseId },
      });
      reply = String(answer.response ?? answer.intermediate_response ?? "");
    } catch (err) {
      logger.warn("Client evidence: suggesting proof failed", { err, caseId });
      throw new HttpError("We couldn't suggest what to add just now.", 502, "EVIDENCE_FAILED");
    }

    const { suggestions, fromAi } = parseEvidenceReply(reply, language);
    if (!fromAi) logger.info("Client evidence: using general suggestions", { caseId });
    const rows = await MissingEvidenceRepo.createClientIntakeOnce(
      caseId,
      suggestions.map((s) => ({ label: s.title, detail: s.why || null, suggestedSource: s.source })),
    );
    // Files added before there were suggestions (with the story or in chat) have no note yet, and
    // may be some of this proof. Not waited for: the screen picks the results up.
    void ClientEvidenceSvc.draftExisting(caseId, userId);
    return stateOf(rows);
  }

  /** The notes on every document already read, a batch at a time. Never throws. */
  private static async draftExisting(caseId: string, userId: string): Promise<void> {
    for (let i = 0; i < START_BATCHES; i++) {
      const { found, tried } = await ClientEvidenceSvc.draftBatch(caseId, userId);
      if (found < DRAFT_BATCH || !tried) return;
    }
  }

  /**
   * Drafts the note on each of the case's newly read documents that has none, in the story's
   * language, from what was read and the suggestion it fills. The same reply says which open
   * suggestion the document is, when it clearly is one, and that suggestion is then filled. Only
   * on a case in the evidence step (it has suggestions), and at most a batch at a time. Run after the case's documents are read
   * (case-post-extraction.ts), before the intake reading, so the reading has the notes. A draft that
   * comes back empty or unusable is saved as tried; a failed call is tried again next time. Never
   * throws. Returns how many notes were drafted.
   */
  static async draftNotes(caseId: string, userId: string): Promise<number> {
    return (await ClientEvidenceSvc.draftBatch(caseId, userId)).drafted;
  }

  /** One batch of draftNotes. `found`: the documents it listed; `tried`: those now marked as tried,
   * with a note or without. */
  private static async draftBatch(caseId: string, userId: string): Promise<{ drafted: number; found: number; tried: number }> {
    let drafted = 0;
    let found = 0;
    let tried = 0;
    try {
      const suggestions = await MissingEvidenceRepo.listClientIntake(caseId);
      if (!suggestions.length) return { drafted, found, tried };
      const docs = await DocumentNoteRepo.listNeedingDraft(caseId);
      found = docs.length;
      if (!found) return { drafted, found, tried };
      const tenantCode = await CaseAccess.resolveTenantCode(caseId);
      const story = (await IntakeChatRepo.listByCase(caseId)).find((m) => m.role === "user")?.content ?? "";
      const language = languageOf(story, tenantCode);

      // Not one the lawyer has settled, either.
      const unsettled = suggestions.filter((s) => s.status === "OPEN");
      let open = stateOf(unsettled).suggestions.filter((s) => s.state === "OPEN");
      for (const doc of docs) {
        // Claimed for the length of its AI call: this also runs when documents finish being read and
        // when the suggestions are written, which can be at the same time.
        let claimedAt: Date | undefined;
        try {
          await AiGenerationLockSvc.begin(doc.id, "clientDocumentNote", undefined, (startedAt) => { claimedAt = startedAt; });
        } catch (err) {
          if (err instanceof HttpError && err.statusCode === 409) continue;
          throw err;
        }
        try {
          if (!await DocumentNoteRepo.needsDraft(doc.id)) continue;
          // A document the client added for one suggestion, or that already fills one, is that one.
          const fills = suggestions.find((s) => s.filledByDocumentId === doc.id)?.label ?? null;
          const candidates = fills || doc.evidenceSuggestionId ? [] : open;
          let reply: string;
          try {
            if (!await ConsentSvc.mayRunAi(userId)) break;
            const pack = await buildFactExcerptPack([{ id: doc.id, name: doc.name }]);
            const prompt = buildNotePrompt({
              name: doc.name,
              category: doc.category,
              content: pack.text.slice(0, NOTE_CONTENT_MAX_CHARS),
              fills,
              story: story.slice(0, NOTE_STORY_MAX_CHARS),
              language,
              recording: isRecording(doc),
              open: candidates.map((s) => s.title),
            });
            // A JSON-writing task, routed as the intake reading's is; the language is named in the prompt.
            const answer = await callChatWonderRest(prompt, await getChatWonderSessionId(), undefined, tenantCode, {
              audience: "clients", usage: { feature: "clientDocumentNote", userId, caseId },
            });
            reply = String(answer.response ?? answer.intermediate_response ?? "");
          } catch (err) {
            logger.warn("Client evidence: drafting a note failed, will try again", { err, caseId, documentId: doc.id });
            continue;
          }
          if (!await ConsentSvc.mayRunAi(userId)) break;
          const read = readNoteReply(reply, language);
          // An empty reply is the AI having nothing to say; anything else dropped is worth knowing about.
          if ("why" in read && read.why !== "empty") {
            logger.info("Client evidence: a drafted note was discarded", { caseId, documentId: doc.id, why: read.why, replyChars: reply.length });
          }
          // Before the note, whose arrival is when the app reads the suggestions again. A match that
          // can't be saved never costs the client their note.
          const fits = readFits(reply, candidates.length);
          if (fits !== null) {
            const suggestion = candidates[fits];
            if (await MissingEvidenceRepo.fillClientIntake(suggestion.id, caseId, doc.id).catch((err) => {
              logger.warn("Client evidence: filling a suggestion failed", { err, caseId, documentId: doc.id });
              return false;
            })) open = open.filter((s) => s.id !== suggestion.id);
          }
          const saved = await DocumentNoteRepo.saveDraft(doc.id, read.note);
          if (saved) tried += 1;
          if (saved && read.note) drafted += 1;
        } finally {
          await AiGenerationLockSvc.finish(doc.id, "clientDocumentNote", "DONE", undefined, claimedAt).catch((err) =>
            logger.warn("Client evidence: releasing a document's note failed", { err, caseId, documentId: doc.id }));
        }
      }
      return { drafted, found, tried };
    } catch (err) {
      logger.error("Client evidence: drafting notes failed", { err, caseId });
      return { drafted, found, tried };
    }
  }

  /** The client's own note on one of their documents, replacing any draft (empty clears it). */
  static async setNote(workspace: ClientWorkspace, caseId: string, documentId: string, note: string): Promise<{ documentId: string; note: string | null; noteBy: "CLIENT" }> {
    if (workspace.tenantCode !== "KR") {
      await ClientCaseSvc.load(workspace, caseId);
      const text = maskResidentNumbers(note.trim(), workspace.tenantCode);
      if (!(await DocumentNoteRepo.saveClientNote(documentId, caseId, text))) throw new HttpError("Document not found", 404);
      return { documentId, note: text || null, noteBy: "CLIENT" };
    }
    const result = await reviewDocumentNote(workspace, caseId, documentId, { action: "MANUAL", note });
    return { documentId, note: result.note, noteBy: "CLIENT" };
  }

  /** "Done": the client has added what they have. The intake reading runs once over the new proof
   * and notes (its fingerprint skips it when nothing changed). Returns the suggestions. */
  static async done(workspace: ClientWorkspace, userId: string, caseId: string): Promise<EvidenceState | null> {
    await ClientCaseSvc.load(workspace, caseId);
    await ClientIntakeSvc.scheduleAuto(caseId, userId, "evidence");
    const rows = await MissingEvidenceRepo.listClientIntake(caseId);
    return rows.length ? stateOf(rows) : null;
  }

  /** "I don't have this" (`dismissed` true), or taking it back. The gap stays open for the lawyer. */
  static async setDismissed(workspace: ClientWorkspace, caseId: string, suggestionId: string, dismissed: boolean): Promise<EvidenceState> {
    await ClientCaseSvc.load(workspace, caseId);
    if (!(await MissingEvidenceRepo.setClientDismissed(suggestionId, caseId, dismissed ? new Date() : null))) {
      throw new HttpError("Suggestion not found", 404);
    }
    return stateOf(await MissingEvidenceRepo.listClientIntake(caseId));
  }
}

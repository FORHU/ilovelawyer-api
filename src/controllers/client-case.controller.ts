import ClientEvidenceReferenceSvc, { type ReferenceFields, type ReferenceChanges } from "../services/client-evidence-reference.service";
import ClientEvidenceDraftSvc from "../services/client-evidence-draft.service";
import { MAX_EVIDENCE_DATES, realDay } from "../services/evidence-date.service";
import { clientWorkspaceOf } from "../middleware/require-client-account.middleware";
import { Request, Response } from "express";
import type { ObjectSchema } from "joi";
import type { MessageScope } from "../utils/message-scope";
import { reviewDocumentNote, type NoteDecision } from "../services/client-note-review.service";
import ClientCaseSvc, { type ClientCaseChanges, type NewClientCase } from "../services/client-case.service";
import { addTurnToCase } from "../services/client-conversation.service";
import CaseAreaSvc from "../services/case-area.service";
import ClientOverviewSvc from "../services/client-overview.service";
import ClientCaseOverviewSvc from "../services/client-case-overview.service";
import ClientIntakeSvc from "../services/client-intake.service";
import DocumentCommentSvc from "../services/document-comment.service";
import ClientBillingSvc from "../services/client-billing.service";
import ClientCaseSummarySvc from "../services/client-case-summary.service";
import ClientStorySvc from "../services/client-story.service";
import LegacyConversationSvc from "../services/client-legacy-conversation.service";
import { type AnswerVia } from "../services/client-questions.service";
import ClientFolders from "../services/client-document-folder.service";
import ClientEvidenceSvc from "../services/client-evidence.service";
import HttpError from "../utils/http-error";
import ClientCaseDeletionSvc from "../services/client-case-deletion.service";
import { shownIntake } from "../utils/intake-people";
import { contentDisposition } from "../utils/content-disposition";
import { CLIENT_DOCUMENT_EXTENSIONS } from "../constants";
import {
  createEvidenceReferenceSchema,
  patchEvidenceReferenceSchema,
  addClientDocumentSchema,
  answerClientQuestionSchema,
  intakeConversationSchema,
  correctClientStorySchema,
  dismissEvidenceSuggestionSchema,
  documentNoteSchema, noteDecisionSchema,
  bulkDocumentCategorySchema, clientDocumentFolderSchema,
  skipClientQuestionSchema,
  createClientCaseSchema,
  exportClientCaseSummarySchema,
  presignClientDocumentSchema,
  presignVoiceMessageSchema,
  sendClientMessageSchema,
  evidenceAnswerSchema,
  clientSummarySchema,
  documentCommentReplySchema,
  sendVoiceMessageSchema,
  chooseLawyerSchema,
  startClientStorySchema,
  updateClientCaseSchema,
} from "../validation/client-case.validation";

function validate<T>(schema: ObjectSchema<T>, body: unknown, tenantCode?: string): T {
  const { error, value } = schema.validate(body, { stripUnknown: true, context: { tenantCode } });
  if (error) throw new HttpError(error.message, 400);
  return value;
}

/** `area`, from an app that predates several areas per case, as a list of one. */
function withAreas<T extends { area?: string; areas?: string[] }>({ area, ...rest }: T): Omit<T, "area"> {
  return area === undefined ? rest : { ...rest, areas: [area] };
}

/** The client app's case routes. requireClientAccount has already set the request's workspace to the
 * client's personal workspace. */
export default class ClientCaseCtrl {
  static async list(req: Request, res: Response) {
    res.status(200).json(await ClientCaseSvc.list(clientWorkspaceOf(req), req.query.archived === "true"));
  }

  /** What the app tells the client before they upload: the file types the API accepts. There's no
   * size limit (decided 2026-12-07), so there's no `maxBytes`. */
  static async limits(_req: Request, res: Response) {
    res.status(200).json({ upload: { extensions: CLIENT_DOCUMENT_EXTENSIONS } });
  }

  static async get(req: Request, res: Response) {
    res.status(200).json(await ClientCaseSvc.get(clientWorkspaceOf(req), req.params.caseId));
  }

  /** The "Type of issue" choices: the switched-on case areas, in order. */
  /** The client's own site's list: a KR client picks from KR's areas. */
  static async caseAreas(req: Request, res: Response) {
    res.status(200).json(await CaseAreaSvc.listActive(clientWorkspaceOf(req).tenantCode));
  }

  static async create(req: Request, res: Response) {
    // The schema needs one of areas or area, so withAreas always leaves areas set.
    const workspace = clientWorkspaceOf(req);
    const input = withAreas(validate<NewClientCase & { area?: string }>(createClientCaseSchema, req.body, workspace.tenantCode));
    res.status(201).json(await ClientCaseSvc.create(workspace, req.user.userId, input));
  }

  /** The story-first way in: makes the case from the client's story and starts reading it. 202, as
   * the reading finishes in the background (poll GET .../intake). */
  static async startStory(req: Request, res: Response) {
    const { text, chosenLawyerId } = validate<{ text: string; chosenLawyerId?: string | null }>(startClientStorySchema, req.body);
    res.status(202).json(await LegacyConversationSvc.story(clientWorkspaceOf(req), req.user.userId, text, undefined, req.get("Idempotency-Key"), chosenLawyerId));
  }

  /** The story's key facts, as chips for the screen while it's read. */
  static async storyFacts(req: Request, res: Response) {
    res.status(200).json(await ClientStorySvc.facts(clientWorkspaceOf(req), req.user.userId, req.params.caseId));
  }

  /** "Something's not right": the client's fix to the story, read together with it. */
  static async correctStory(req: Request, res: Response) {
    const { text } = validate<{ text: string }>(correctClientStorySchema, req.body);
    res.status(202).json(await LegacyConversationSvc.story(clientWorkspaceOf(req), req.user.userId, text, req.params.caseId, req.get("Idempotency-Key")));
  }

  /** Open the reviewed conversation from an older Questions link. */
  static async startQuestions(req: Request, res: Response) {
    res.status(200).json(await LegacyConversationSvc.start(clientWorkspaceOf(req), req.user.userId, req.params.caseId));
  }

  static async converse(req: Request, res: Response) {
    const input = validate<{ after: string | null; text: string }>(intakeConversationSchema, req.body);
    res.json(await LegacyConversationSvc.converse(clientWorkspaceOf(req), req.user.userId, req.params.caseId, input));
  }

  /** The evidence step: the proof suggested for the case, written once with the AI. */
  static async startEvidence(req: Request, res: Response) {
    res.status(200).json(await ClientEvidenceSvc.start(clientWorkspaceOf(req), req.user.userId, req.params.caseId));
  }

  /** The proof suggested for the case, without writing any (null when there's none yet). */
  static async evidence(req: Request, res: Response) {
    res.status(200).json(await ClientEvidenceSvc.read(clientWorkspaceOf(req), req.params.caseId));
  }

  static async listEvidenceReferences(req: Request, res: Response) {
    res.json(await ClientEvidenceReferenceSvc.list(clientWorkspaceOf(req), req.params.caseId));
  }

  static async addEvidenceReference(req: Request, res: Response) {
    const { id, ...fields } = validate<ReferenceFields & { id: string }>(createEvidenceReferenceSchema, req.body);
    res.status(201).json(await ClientEvidenceReferenceSvc.add(clientWorkspaceOf(req), req.params.caseId, id, fields));
  }

  static async updateEvidenceReference(req: Request, res: Response) {
    const changes = validate<ReferenceChanges>(patchEvidenceReferenceSchema, req.body);
    res.json(await ClientEvidenceReferenceSvc.update(clientWorkspaceOf(req), req.params.caseId, req.params.referenceId, changes));
  }

  static async listDocumentFolders(req: Request, res: Response) {
    res.json(await ClientFolders.list(clientWorkspaceOf(req), req.params.caseId));
  }

  static async createDocumentFolder(req: Request, res: Response) {
    const { name } = validate<{ name: string }>(clientDocumentFolderSchema, req.body);
    res.status(201).json(await ClientFolders.create(clientWorkspaceOf(req), req.user.userId, req.params.caseId, name));
  }

  static async categorizeDocuments(req: Request, res: Response) {
    const { documentIds, category } = validate<{ documentIds: string[]; category: string | null }>(bulkDocumentCategorySchema, req.body);
    res.json(await ClientEvidenceSvc.categorizeDocuments(clientWorkspaceOf(req), req.user.userId, req.params.caseId, documentIds, category));
  }

  static async reviewNote(req: Request, res: Response) {
    if (clientWorkspaceOf(req).tenantCode !== "KR") throw new HttpError("Not found", 404);
    const decision = validate<NoteDecision>(noteDecisionSchema, req.body);
    res.json(await reviewDocumentNote(clientWorkspaceOf(req), req.params.caseId, req.params.documentId, decision));
  }

  static async evidenceDraftUrl(req: Request, res: Response) {
    if (clientWorkspaceOf(req).tenantCode !== "KR") throw new HttpError("Not found", 404);
    res.json(await ClientEvidenceDraftSvc.url(clientWorkspaceOf(req), req.user.userId, req.params.caseId, req.params.draftId));
  }

  /** The client's own note on one of their documents. */
  static async setDocumentNote(req: Request, res: Response) {
    const { note } = validate<{ note: string }>(documentNoteSchema, req.body);
    res.status(200).json(await ClientEvidenceSvc.setNote(clientWorkspaceOf(req), req.params.caseId, req.params.documentId, note));
  }

  /** The evidence step's Done: reads the case once over the new proof. */
  static async evidenceDone(req: Request, res: Response) {
    res.status(200).json(await ClientEvidenceSvc.done(clientWorkspaceOf(req), req.user.userId, req.params.caseId));
  }

  /** "I don't have this" on a suggestion, or taking it back. */
  static async dismissEvidence(req: Request, res: Response) {
    const { dismissed } = validate<{ dismissed: boolean }>(dismissEvidenceSuggestionSchema, req.body);
    res.status(200).json(await ClientEvidenceSvc.setDismissed(clientWorkspaceOf(req), req.params.caseId, req.params.suggestionId, dismissed));
  }

  /** Where the case's questions are, without starting them (null when there's no list). */
  static async questions(req: Request, res: Response) {
    res.status(200).json(await LegacyConversationSvc.questions(clientWorkspaceOf(req), req.user.userId, req.params.caseId));
  }

  /** The client's answer to the question they're on. */
  static async answerQuestion(req: Request, res: Response) {
    const input = validate<{ questionId: string; text: string; via: AnswerVia }>(answerClientQuestionSchema, req.body);
    res.status(200).json(await LegacyConversationSvc.answer(clientWorkspaceOf(req), req.user.userId, req.params.caseId, input));
  }

  /** "I don't know, skip". */
  static async skipQuestion(req: Request, res: Response) {
    const input = validate<{ questionId: string; text?: string }>(skipClientQuestionSchema, req.body);
    res.status(200).json(await LegacyConversationSvc.skip(clientWorkspaceOf(req), req.user.userId, req.params.caseId, input));
  }

  static async update(req: Request, res: Response) {
    const workspace = clientWorkspaceOf(req);
    const input = withAreas(validate<ClientCaseChanges & { area?: string }>(updateClientCaseSchema, req.body, workspace.tenantCode));
    res.status(200).json(await ClientCaseSvc.update(workspace, req.user.userId, req.params.caseId, input));
  }

  /** Sets the lawyer the client chose for the case, or clears it (null). */
  static async chooseLawyer(req: Request, res: Response) {
    const { lawyerId } = validate<{ lawyerId: string | null }>(chooseLawyerSchema, req.body);
    res.status(200).json(await ClientCaseSvc.chooseLawyer(clientWorkspaceOf(req), req.params.caseId, lawyerId));
  }

  static async archive(req: Request, res: Response) {
    await ClientCaseSvc.archive(clientWorkspaceOf(req), req.user.userId, req.params.caseId);
    res.status(204).end();
  }

  static async unarchive(req: Request, res: Response) {
    res.status(200).json(await ClientCaseSvc.unarchive(clientWorkspaceOf(req), req.user.userId, req.params.caseId));
  }

  static async remove(req: Request, res: Response) {
    const workspace = clientWorkspaceOf(req);
    if (req.query.now !== undefined) {
      if (req.query.now !== "true" || req.body?.confirm !== true) throw new HttpError("Confirm immediate deletion", 400);
      await ClientCaseSvc.remove(workspace, req.user.userId, req.params.caseId, true);
    } else {
      await ClientCaseSvc.remove(workspace, req.user.userId, req.params.caseId);
    }
    res.status(204).end();
  }

  static async pending(req: Request, res: Response) {
    res.json(await ClientCaseDeletionSvc.list(clientWorkspaceOf(req).id, req.user.userId));
  }

  static async restore(req: Request, res: Response) {
    await ClientCaseDeletionSvc.restore(clientWorkspaceOf(req).id, req.user.userId, req.params.caseId);
    res.status(204).end();
  }

  static async listMessages(req: Request, res: Response) {
    res.status(200).json(await ClientCaseSvc.listMessages(clientWorkspaceOf(req), req.user.userId, req.params.caseId, req.query.account === "true"));
  }

  static async sendMessage(req: Request, res: Response) {
    const { text, documentIds, scope } = validate<{ text: string; documentIds?: string[]; scope?: MessageScope }>(sendClientMessageSchema, req.body);
    res.status(202).json(await ClientCaseSvc.sendMessage(clientWorkspaceOf(req), req.user.userId, req.params.caseId, text, documentIds, scope));
  }

  static async cancelMessage(req: Request, res: Response) {
    res.status(200).json(await ClientCaseSvc.cancelMessage(clientWorkspaceOf(req), req.user.userId, req.params.caseId, req.params.messageId));
  }

  static async addMessage(req: Request, res: Response) {
    res.json(await addTurnToCase({ workspace: clientWorkspaceOf(req), userId: req.user.userId }, req.params.caseId, req.params.messageId));
  }

  static async deleteMessage(req: Request, res: Response) {
    await ClientCaseSvc.deleteMessage(clientWorkspaceOf(req), req.params.caseId, req.params.messageId);
    res.status(204).end();
  }

  static async listEvidenceDrafts(req: Request, res: Response) {
    res.json(await ClientEvidenceDraftSvc.list(clientWorkspaceOf(req), req.user.userId, req.params.caseId));
  }

  static async startEvidenceDraft(req: Request, res: Response) {
    const { filename, fileSize, contentType } = validate(presignClientDocumentSchema, req.body);
    const suggestionId = req.body.suggestionId;
    if (suggestionId != null && (typeof suggestionId !== "string" || !suggestionId || suggestionId.length > 128)) throw new HttpError("Invalid evidence suggestion", 400);
    res.status(201).json(await ClientEvidenceDraftSvc.start(clientWorkspaceOf(req), req.user.userId, req.params.caseId, { filename, fileSize, contentType }, "FILE", suggestionId));
  }

  static async uploadedEvidenceDraft(req: Request, res: Response) {
    res.json(await ClientEvidenceDraftSvc.uploaded(clientWorkspaceOf(req), req.user.userId, req.params.caseId, req.params.draftId));
  }

  static async setEvidenceDraftNote(req: Request, res: Response) {
    const { note } = validate<{ note: string }>(documentNoteSchema, req.body);
    await ClientEvidenceDraftSvc.setNote(clientWorkspaceOf(req), req.user.userId, req.params.caseId, req.params.draftId, note);
    res.sendStatus(204);
  }

  static async answerEvidenceDraft(req: Request, res: Response) {
    const { answer } = validate<{ answer: string | null }>(evidenceAnswerSchema, req.body);
    res.json(await ClientEvidenceDraftSvc.answer(clientWorkspaceOf(req), req.user.userId, req.params.caseId, req.params.draftId, answer));
  }

  static async confirmEvidenceDraft(req: Request, res: Response) {
    // `events` has every date the client ticked; eventDate and eventPurpose are an older app's one.
    const {events,eventDate,eventPurpose} = req.body ?? {};
    const dates: unknown = events ?? (eventDate != null ? [{date:eventDate,purpose:eventPurpose}] : []);
    const valid = (d: any) => realDay(d?.date) && typeof d.purpose === "string" && !!d.purpose.trim() && d.purpose.length <= 500;
    if (!Array.isArray(dates) || dates.length > MAX_EVIDENCE_DATES || !dates.every(valid)) throw new HttpError("Confirm a valid date and event description",400,"INVALID_EVIDENCE_DATE");
    res.json(await ClientEvidenceDraftSvc.confirm(clientWorkspaceOf(req), req.user.userId, req.params.caseId, req.params.draftId,
      dates.map(d => ({date:d.date,purpose:d.purpose.trim()}))));
  }

  static async removeEvidenceDraft(req: Request, res: Response) {
    await ClientEvidenceDraftSvc.remove(clientWorkspaceOf(req), req.user.userId, req.params.caseId, req.params.draftId);
    res.status(204).end();
  }

  static async presignDocument(req: Request, res: Response) {
    const file = validate(presignClientDocumentSchema, req.body);
    res.status(200).json(await ClientCaseSvc.presignDocument(clientWorkspaceOf(req), req.user.userId, req.params.caseId, file));
  }

  static async presignVoiceMessage(req: Request, res: Response) {
    const { contentType, fileSize } = validate(presignVoiceMessageSchema, req.body);
    res.status(200).json(await ClientCaseSvc.presignVoiceMessage(clientWorkspaceOf(req), req.params.caseId, contentType, fileSize));
  }

  static async sendVoiceMessage(req: Request, res: Response) {
    const { key } = validate(sendVoiceMessageSchema, req.body);
    res.status(202).json(await ClientCaseSvc.sendVoiceMessage(clientWorkspaceOf(req), req.user.userId, req.params.caseId, key));
  }

  static async addDocument(req: Request, res: Response) {
    const file = validate(addClientDocumentSchema, req.body);
    res.status(201).json(await ClientCaseSvc.addDocument(clientWorkspaceOf(req), req.user.userId, req.params.caseId, file));
  }

  static async removeDocument(req: Request, res: Response) {
    await ClientCaseSvc.removeDocument(clientWorkspaceOf(req), req.user.userId, req.params.caseId, req.params.documentId);
    res.status(204).end();
  }

  static async documentUrl(req: Request, res: Response) {
    res.status(200).json(await ClientCaseSvc.documentUrl(clientWorkspaceOf(req), req.params.caseId, req.params.documentId));
  }

  static async videoAnalysisStatus(req: Request, res: Response) {
    res.status(200).json(await ClientCaseSvc.videoAnalysisStatus(clientWorkspaceOf(req), req.params.caseId, req.params.documentId));
  }

  static async retryDocument(req: Request, res: Response) {
    res.status(200).json(await ClientCaseSvc.retryDocument(clientWorkspaceOf(req), req.params.caseId, req.params.documentId));
  }

  static async overview(req: Request, res: Response) {
    res.status(200).json(await ClientCaseOverviewSvc.get(clientWorkspaceOf(req), req.params.caseId));
  }

  static async generateOverview(req: Request, res: Response) {
    res.status(202).json(await ClientOverviewSvc.beginQueued(clientWorkspaceOf(req), req.user.userId, req.params.caseId));
  }

  static async intake(req: Request, res: Response) {
    res.status(200).json(shownIntake(await ClientIntakeSvc.get(clientWorkspaceOf(req), req.params.caseId, req.user.userId)));
  }

  /** B6: the lawyers' comments on the case's documents, and the client's replies, for the Feed. */
  static async documentComments(req: Request, res: Response) {
    res.status(200).json(await DocumentCommentSvc.listForClient(clientWorkspaceOf(req), req.params.caseId));
  }

  static async replyToDocumentComment(req: Request, res: Response) {
    const { replyTo, body } = validate<{ replyTo: string; body: string }>(documentCommentReplySchema, req.body);
    res.status(201).json(await DocumentCommentSvc.replyForClient(clientWorkspaceOf(req), req.user.userId, req.params.caseId, req.params.documentId, replyTo, body));
  }

  /** PUT /cases/:caseId/intake/summary (B2): the client's own summary in place of the AI's, or
   * null to go back to it. Replies with the intake, as GET does. */
  static async editIntakeSummary(req: Request, res: Response) {
    const { summary } = validate<{ summary: string | null }>(clientSummarySchema, req.body);
    res.status(200).json(shownIntake(await ClientIntakeSvc.setClientSummary(clientWorkspaceOf(req), req.user.userId, req.params.caseId, summary)));
  }

  /** The client's Case summary PDF, sent as the download itself (ClientCaseSummarySvc). */
  static async exportSummary(req: Request, res: Response) {
    const { format, lang } = validate<{ format: "pdf" | "zip"; lang: "en" | "ko" | "tl" | "story" }>(exportClientCaseSummarySchema, req.query);

    if (format === "zip") {
      let started = false;
      try {
        // Waits for the client to catch up when its connection is slower than our database and storage.
        const sink = (chunk: Buffer) => {
          if (!started) {
            started = true;
            res.status(200);
            res.setHeader("Content-Type", "application/zip");
            res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
            res.setHeader("X-Content-Type-Options", "nosniff");
            res.setHeader("Cache-Control", "private, no-store");
          }
          return res.write(chunk) ? undefined : new Promise<void>((resolve) => res.once("drain", resolve));
        };
        await ClientCaseSummarySvc.streamZip(
          clientWorkspaceOf(req),
          req.user.userId,
          req.params.caseId,
          lang,
          sink,
          undefined,
          (filename) => res.setHeader("Content-Disposition", contentDisposition(filename)),
        );
        res.end();
      } catch (err) {
        // A guard clause (INTAKE_RUNNING/INTAKE_EMPTY) fails before any byte is written, so it can
        // still be reported the normal way — same 409/code the pdf export gives for the same case.
        // Once streaming has actually started, headers are already sent and an error page can't
        // be; the client sees a failed download instead of a truncated file that looks complete.
        if (!started) throw err;
        res.destroy(err as Error);
      }
      return;
    }

    const { buffer, filename } = await ClientCaseSummarySvc.exportPdf(clientWorkspaceOf(req), req.user.userId, req.params.caseId, lang);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Length", String(buffer.length));
    res.setHeader("Content-Disposition", contentDisposition(filename));
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.status(200).send(buffer);
  }

  static async refreshIntake(req: Request, res: Response) {
    res.status(202).json(shownIntake(await ClientIntakeSvc.beginQueued(clientWorkspaceOf(req), req.user.userId, req.params.caseId)));
  }

  static async lawyerReadiness(req: Request, res: Response) {
    res.status(200).json(await ClientCaseSvc.lawyerReadiness(clientWorkspaceOf(req), req.user.userId, req.params.caseId));
  }

  static async missingEvidence(req: Request, res: Response) {
    res.status(200).json(await ClientCaseSvc.missingEvidence(clientWorkspaceOf(req), req.user.userId, req.params.caseId));
  }

  /** The old POST /payments/case and /payments/case/quote. Cases are free now (ADR 0019); a client
   * app still open from before gets a clear answer instead of a 404. */
  static async casePaymentGone(_req: Request, _res: Response) {
    throw new HttpError("Cases are free now. Refresh the page to create your case.", 410, "CASES_ARE_FREE");
  }

  /** The old POST /payments/top-up/quote and /cases/:caseId/top-ups. Chat credits aren't sold any
   * more; a client app still open from before gets a clear answer instead of a 404. */
  static async topUpGone(_req: Request, _res: Response) {
    throw new HttpError("Chat credits are no longer sold. Refresh the page.", 410, "TOP_UPS_WITHDRAWN");
  }

  /** Where a payment stands; checks a pending Stripe payment with Stripe first. */
  static async paymentStatus(req: Request, res: Response) {
    res.status(200).json(await ClientBillingSvc.paymentStatus(req.user.userId, req.params.paymentId));
  }
}

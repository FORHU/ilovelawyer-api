import Joi from "joi";
import { CLIENT_DOCUMENT_EXTENSIONS, CLIENT_DOCUMENT_FILENAME_PATTERN } from "../constants";
import {
  CLIENT_CASE_NOTES_MAX_LENGTH,
  KR_CLIENT_CASE_NOTES_MAX_LENGTH,
  CLIENT_CASE_TITLE_MAX_LENGTH,
  CLIENT_CASE_WHERE_MAX_LENGTH,
  CLIENT_MESSAGE_DOCUMENTS_MAX,
  CLIENT_MESSAGE_MAX_LENGTH,
  CLIENT_PARTY_ROLES,
  CLIENT_STORY_CORRECTION_MAX_LENGTH,
  CLIENT_STORY_MAX_LENGTH,
  CLIENT_STORY_MIN_LENGTH,
  VOICE_MESSAGE_MAX_BYTES,
} from "../constants/client-case.constants";
import { CLIENT_SIDES, PARTY_NAME_MAX_LENGTH, UK_JURISDICTIONS } from "./case.validation";
import { MESSAGE_SCOPE_KINDS } from "../utils/message-scope";
import { ANSWER_MAX_CHARS } from "../utils/evidence-question-plan";
import { CLIENT_SUMMARY_MAX_LENGTH } from "../utils/client-summary";

const referenceFields = {
  label: Joi.string().trim().min(1).max(240),
  heldBy: Joi.string().trim().max(500).allow(null).empty(""),
  note: Joi.string().trim().max(2000).allow(null).empty(""),
};
export const createEvidenceReferenceSchema = Joi.object({
  ...referenceFields, label: referenceFields.label.required(), id: Joi.string().uuid().required(),
});
export const patchEvidenceReferenceSchema = Joi.object({
  ...referenceFields, revision: Joi.number().integer().min(1).required(), documentId: Joi.string().uuid().allow(null),
}).or("label", "heldBy", "note", "documentId");

const filename = Joi.string()
  .required()
  .pattern(CLIENT_DOCUMENT_FILENAME_PATTERN)
  .messages({ "string.pattern.base": `Unsupported file type. Supported formats: ${CLIENT_DOCUMENT_EXTENSIONS.join(", ").toUpperCase()}.` });
const fileSize = Joi.number().integer().min(0);

const otherParties = Joi.array()
  .items(
    Joi.object({
      name: Joi.string().trim().min(1).max(PARTY_NAME_MAX_LENGTH).required(),
      role: Joi.string()
        .valid(...CLIENT_PARTY_ROLES)
        .required(),
    }),
  )
  .max(20);

const notes = Joi.string().trim().allow("").when("$tenantCode", {
  is: Joi.valid("KR").required(),
  then: Joi.string().max(KR_CLIENT_CASE_NOTES_MAX_LENGTH),
  otherwise: Joi.string().max(CLIENT_CASE_NOTES_MAX_LENGTH),
});

// CaseArea codes, one or more; CaseAreaSvc.forCase checks them against the site's list. `area` (one
// code) is what the app sent before a case could have several; still taken, as a list of one.
const areas = Joi.array().items(Joi.string().max(40)).min(1).unique();
const area = Joi.string().max(40);

// "Outside the UK" is no longer offered: there are no lawyers outside the UK to take the case. Only
// false is taken (on an edit, alone, it clears the mark from an older case: ClientCaseSvc.regionOf).
const outsideUk = Joi.boolean()
  .valid(false)
  .messages({ "any.only": "Pick England and Wales, Scotland or Northern Ireland." });

/** The lawyer chosen before the case existed (Find a lawyer). */
const chosenLawyerId = Joi.string().uuid().allow(null).optional();

export const chooseLawyerSchema = Joi.object({ lawyerId: Joi.string().uuid().allow(null).required() });

export const createClientCaseSchema = Joi.object({
  title: Joi.string().trim().min(1).max(CLIENT_CASE_TITLE_MAX_LENGTH).required(),
  areas,
  area,
  // null: not known yet. The client still gets the AI, but no lawyer until it's set.
  ukJurisdiction: Joi.string()
    .valid(...UK_JURISDICTIONS)
    .allow(null)
    .required(),
  outsideUk: outsideUk.optional(),
  where: Joi.string().trim().allow("").max(CLIENT_CASE_WHERE_MAX_LENGTH).optional(),
  side: Joi.string()
    .valid(...CLIENT_SIDES)
    .allow(null)
    .optional(),
  others: otherParties.optional(),
  notes: notes.optional(),
  chosenLawyerId,
}).xor("areas", "area");

/** Editing a case: any of the details the wizard asked for, but at least one. */
export const updateClientCaseSchema = Joi.object({
  title: Joi.string().trim().min(1).max(CLIENT_CASE_TITLE_MAX_LENGTH),
  areas,
  area,
  ukJurisdiction: Joi.string()
    .valid(...UK_JURISDICTIONS)
    .allow(null),
  outsideUk,
  where: Joi.string().trim().allow("").max(CLIENT_CASE_WHERE_MAX_LENGTH),
  side: Joi.string()
    .valid(...CLIENT_SIDES)
    .allow(null),
  others: otherParties,
  notes,
})
  .min(1)
  .oxor("areas", "area");

export const sendClientMessageSchema = Joi.object({
  text: Joi.string().trim().min(1).max(CLIENT_MESSAGE_MAX_LENGTH).required(),
  // The case's documents to send with it. Repeats are folded in ClientCaseSvc.sendMessage.
  documentIds: Joi.array().items(Joi.string().trim().min(1)).max(CLIENT_MESSAGE_DOCUMENTS_MAX).optional(),
  // What the message is about (utils/message-scope.ts). No scope is the whole case.
  scope: Joi.object({
    kind: Joi.string()
      .valid(...MESSAGE_SCOPE_KINDS)
      .required(),
    documentId: Joi.when("kind", {
      is: "document",
      then: Joi.string().trim().min(1).max(128).required(),
      otherwise: Joi.forbidden(),
    }),
  }).optional(),
});

/** The client's tap answer to the AI's question about a waiting file; null takes it back. Checked
 * against the answers offered in ClientEvidenceDraftSvc.answer. */
export const evidenceAnswerSchema = Joi.object({
  answer: Joi.string().trim().min(1).max(ANSWER_MAX_CHARS).allow(null).required(),
});

/** The case summary in the client's own words (B2); null or empty goes back to the AI's. */
export const clientSummarySchema = Joi.object({
  summary: Joi.string().trim().max(CLIENT_SUMMARY_MAX_LENGTH).allow(null, "").required(),
});

/** B6: the client's answer to a lawyer's comment on one of their documents. */
export const documentCommentReplySchema = Joi.object({
  replyTo: Joi.string().uuid().required(),
  body: Joi.string().trim().min(1).max(2000).required(),
});

export const startClientStorySchema = Joi.object({
  text: Joi.string()
    .trim()
    .min(CLIENT_STORY_MIN_LENGTH)
    .max(CLIENT_STORY_MAX_LENGTH)
    .required(),
  chosenLawyerId,
});

export const correctClientStorySchema = Joi.object({
  text: Joi.string().trim().min(1).max(CLIENT_STORY_CORRECTION_MAX_LENGTH).required(),
});

// The Questions step. questionId is the screen's current question (a detail, or "<detail>.followUp").
const questionId = Joi.string().trim().max(40).required();

export const answerClientQuestionSchema = Joi.object({
  questionId,
  text: Joi.string().trim().min(1).max(CLIENT_STORY_CORRECTION_MAX_LENGTH).required(),
  via: Joi.string().valid("tap", "typed", "voice").required(),
});

export const intakeConversationSchema = Joi.object({
  after: Joi.string().uuid().allow(null).required(),
  text: Joi.string().trim().min(1).max(CLIENT_STORY_MAX_LENGTH).required(),
});

export const skipClientQuestionSchema = Joi.object({
  questionId,
  // What the client is shown saying ("I'm not sure."), in their language; English when left out.
  text: Joi.string().trim().max(100).optional(),
});

/** How long the client's own note on a document may be. */
export const DOCUMENT_NOTE_MAX_LENGTH = 500;

const folderName = Joi.string().trim().max(200);
export const clientDocumentFolderSchema = Joi.object({ name: folderName.required() });
export const bulkDocumentCategorySchema = Joi.object({
  documentIds: Joi.array().items(Joi.string().uuid().required()).min(1).unique().required(),
  category: folderName.allow(null).required(),
});

export const noteDecisionSchema = Joi.object({
  action: Joi.string().valid("ACCEPT", "EDIT", "DECLINE", "MANUAL").required(),
  revision: Joi.number().integer().min(0).strict().required(),
  note: Joi.when("action", { is: Joi.valid("EDIT", "MANUAL"), then: Joi.string().trim().min(1).max(DOCUMENT_NOTE_MAX_LENGTH).required(), otherwise: Joi.forbidden() }),
});

// The client's own note on a document; empty clears it.
export const documentNoteSchema = Joi.object({
  note: Joi.string().trim().allow("").max(DOCUMENT_NOTE_MAX_LENGTH).required(),
});

// The evidence step: "I don't have this" (true), or taking it back (false).
export const dismissEvidenceSuggestionSchema = Joi.object({
  dismissed: Joi.boolean().required(),
});

export const presignClientDocumentSchema = Joi.object({
  filename,
  contentType: Joi.string().required(),
  fileSize: fileSize.required(),
});

export const presignVoiceMessageSchema = Joi.object({
  contentType: Joi.string().required(),
  fileSize: Joi.number().integer().min(0).max(VOICE_MESSAGE_MAX_BYTES).optional(),
});

export const sendVoiceMessageSchema = Joi.object({
  key: Joi.string().required(),
});

export const addClientDocumentSchema = Joi.object({
  category: folderName.optional(),
  key: Joi.string().required(),
  name: filename,
  contentType: Joi.string().optional(),
  fileSize: fileSize.optional(),
  // #159: set when this upload is the client's direct answer to a suggested evidence gap (the
  // "fills this gap" UI action) -- an explicit link from what the client actually tapped, not a
  // guess. Invalid/someone-else's-case ids are silently ignored in the service, same as any
  // other id a client could tamper with.
  missingEvidenceId: Joi.string().trim().min(1).optional(),
});

/** GET /api/client/cases/:caseId/export (the client's Case summary): a PDF of the overview and
 * analysis, or a ZIP of that same PDF plus every file the client uploaded ("Download case
 * files"). `lang` is the client app's language, for the document's own labels. */
export const exportClientCaseSummarySchema = Joi.object({
  format: Joi.string().valid("pdf", "zip").default("pdf"),
  lang: Joi.string().valid("en", "ko", "tl", "story").default("en"),
});

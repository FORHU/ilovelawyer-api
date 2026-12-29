import express from "express";
import { supportTenant } from "../lib/support-tenant";
import { withAppLanguage } from "../context/app-language";
import recordCaseAppLanguage from "../middleware/record-case-app-language.middleware";
import { clientWorkspaceOf } from "../middleware/require-client-account.middleware";
import multer from "multer";
import rateLimit from "express-rate-limit";
import asyncHandler from "../utils/async-handler";
import validSession from "../middleware/valid-session.middleware";
import quotationsRemoved from "../middleware/quotations-removed.middleware";
import requireClientAccount from "../middleware/require-client-account.middleware";
import requireConsent from "../middleware/require-consent.middleware";
import { requireClientIntake, requireClientAi, requireClientRequests } from "../middleware/require-client-site-feature.middleware";
import clientTimeline from "./client-timeline.route";
import clientConversations from "./client-conversations.route";
import ClientCaseCtrl from "../controllers/client-case.controller";
import ClientUploadCtrl from "../controllers/client-upload.controller";
import ClientRequestCtrl from "../controllers/client-request.controller";
import caseLawyerInviteRoute from "./case-lawyer-invite.route";
import ClientDictationCtrl from "../controllers/client-dictation.controller";
import ClientLawyerCtrl from "../controllers/client-lawyer.controller";
import ClientGmailCtrl from "../controllers/client-gmail.controller";
import SupportContentCtrl from "../controllers/support-content.controller";
import SupportActionCtrl from "../controllers/support-action.controller";
import SupportTicketCtrl from "../controllers/support-ticket.controller";
import ClientDocumentGraphCtrl from "../controllers/client-document-graph.controller";
import ClientCaseMapCtrl from "../controllers/client-case-map.controller";
import PushDeviceCtrl from "../controllers/push-device.controller";

// A spoken answer is a short clip (180s at most in the app); in memory, since it goes straight to S3
// for the Transcribe job.
const dictationUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
// Each clip starts a billed Transcribe job, so a client can only start so many: per account, ahead of
// the upload so a refused request holds no clip in memory.
const dictationLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  keyGenerator: (req) => req.user.userId,
  message: { message: "You've used voice input a lot just now. Try again in a few minutes, or type instead." },
});

// Each Gmail search fans out to up to 50 Gmail reads, and Google limits each user's quota, so a
// client gets a generous but bounded number of inbox calls.
const gmailLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  keyGenerator: (req) => req.user.userId,
  message: { message: "That's a lot of Gmail searches in a short time. Wait a minute and try again." },
});

const emailImportConsent = requireConsent("EMAIL_IMPORT");

// Each story makes a case and starts an AI reading of it so a client can
// only tell so many in a short time.
const storyLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => req.user.userId,
  message: { message: "You've sent a lot of stories just now. Try again in a few minutes." },
});

// Starting the questions writes the case's list with the AI once; coming back to them is a plain
// read. Bounded all the same, since a start can call the AI.
const questionsLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 30,
  keyGenerator: (req) => req.user.userId,
  message: { message: "That's a lot of tries just now. Wait a few minutes, then carry on with your questions." },
});

// Starting a case's proof suggestions writes them with the AI once; after that a start is a plain
// read. Its own budget, apart from the questions', so a client who just went through the questions
// isn't refused here, and a code so the app can say why (client#412). Rate limits keyed per account.
export const evidenceLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 30,
  keyGenerator: (req) => req.user.userId,
  message: { message: "You've asked for suggestions a lot just now. Wait a few minutes and try again.", code: "EVIDENCE_RATE_LIMITED" },
});

// A typed or spoken answer can ask the AI whether it's complete. Generous: a case has at most six
// questions and their follow-ups.
const answersLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 60,
  keyGenerator: (req) => req.user.userId,
  message: { message: "That's a lot of answers just now. Wait a few minutes, then carry on." },
});

// The Case summary PDF is rendered on every download (nothing is stored), so it's bounded per account.
const caseSummaryLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 30,
  keyGenerator: (req) => req.user.userId,
  message: { message: "You've downloaded a lot of case summaries just now. Try again in a few minutes." },
});

const gmailSuggestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => req.user.userId,
  message: { message: "You've asked the AI for email suggestions a lot just now. Try again in a few minutes, or search yourself." },
});

// A client's chat takes no credits on any site, so this is what bounds it: messages to the AI per
// account, text and voice together.
export const chatLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 30,
  keyGenerator: (req) => req.user.userId,
  message: { message: "You've sent a lot of messages just now. Wait a few minutes and try again.", code: "CHAT_RATE_LIMITED" },
});

/** The client app (ilovelawyer-client): a client's own cases, their AI chat and their documents.
 * Client accounts only; everything runs in the client's personal workspace. */
const router = express.Router();

router.use(validSession, asyncHandler(requireClientAccount));
router.use(withAppLanguage);
// A change to a case keeps the app language on it, for the AI runs the change starts in the
// background (ilovelawyer-api#920). Routes on this router only; sub-routers have their own params.
router.param("caseId", (req, res, next, caseId) => void recordCaseAppLanguage(req, res, next, caseId));
router.use(clientConversations);
router.use("/support", (req, _res, next) => supportTenant.run(clientWorkspaceOf(req).tenantCode, next));


// The Support Chat's published content for a signed-in client (SupportContentSvc).
router.get("/support/content", asyncHandler(SupportContentCtrl.forClient));
// What the Support Chat's actions do for a signed-in client (SupportActionSvc). deletion-check is
// registered first.
router.get("/support/actions/deletion-check", asyncHandler(SupportActionCtrl.deletionCheck));
router.post("/support/actions/:key", asyncHandler(SupportActionCtrl.run));
// The client's Support Ticket: one conversation with the team, and the flow outcomes the chat reports
// (SupportTicketSvc, SupportOutcomeSvc).
const ticketMessageLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 60,
  keyGenerator: (req) => req.user.userId,
  message: { message: "You've sent a lot of messages just now. Wait a few minutes and try again." },
});
router.get("/support/ticket", asyncHandler(SupportTicketCtrl.getThread));
router.post("/support/ticket/messages", ticketMessageLimiter, asyncHandler(SupportTicketCtrl.postMessage));
router.post("/support/ticket/read", asyncHandler(SupportTicketCtrl.markRead));
router.post("/support/outcomes", asyncHandler(SupportTicketCtrl.recordOutcomes));
// Removed with pay per case and with credit top-ups: 410 for a client app still open from before.
router.post("/payments/top-up/quote", asyncHandler(ClientCaseCtrl.topUpGone));
router.post("/payments/case/quote", asyncHandler(ClientCaseCtrl.casePaymentGone));
router.post("/payments/case", asyncHandler(ClientCaseCtrl.casePaymentGone));
router.get("/payments/:paymentId", asyncHandler(ClientCaseCtrl.paymentStatus));

// Speaking instead of typing in a composer (AWS Transcribe): the clip is sent for transcribing, so
// it needs AI-processing consent like the chat does. Nothing is kept once the text is returned.
router.post("/dictations", requireClientIntake, requireConsent("AI_PROCESSING"), dictationLimiter, dictationUpload.single("audio"), asyncHandler(ClientDictationCtrl.start));
router.get("/dictations/:id", asyncHandler(ClientDictationCtrl.result));

// The mobile app's push notification registration: one row per installation (PushDevice).
router.put("/push-devices", asyncHandler(PushDeviceCtrl.register));
router.delete("/push-devices/:installationId", asyncHandler(PushDeviceCtrl.remove));
router.get("/push-preferences", asyncHandler(PushDeviceCtrl.preferences));
router.put("/push-preferences", asyncHandler(PushDeviceCtrl.savePreferences));

router.get("/limits", asyncHandler(ClientCaseCtrl.limits));
// The "Type of issue" choices: the switched-on case areas, in order.
router.get("/case-areas", asyncHandler(ClientCaseCtrl.caseAreas));

router.get("/cases", asyncHandler(ClientCaseCtrl.list));
router.get("/cases/pending-deletion", asyncHandler(ClientCaseCtrl.pending));
router.post("/cases/:caseId/restore-deletion", asyncHandler(ClientCaseCtrl.restore));
router.post("/cases", asyncHandler(ClientCaseCtrl.create));
// The story-first way in (the new-client flow): a case made from the client's story, which the AI
// reads straight away, and their fix to it. Both start AI work, so both need AI-processing consent.
router.post("/cases/story", requireClientIntake, requireConsent("AI_PROCESSING"), storyLimiter, asyncHandler(ClientCaseCtrl.startStory));
router.post("/cases/:caseId/story", requireClientIntake, requireConsent("AI_PROCESSING"), storyLimiter, asyncHandler(ClientCaseCtrl.correctStory));
// The story's key facts as chips, shown while it's read: one small AI call, nothing stored.
router.post("/cases/:caseId/story/facts", requireClientIntake, requireConsent("AI_PROCESSING"), questionsLimiter, asyncHandler(ClientCaseCtrl.storyFacts));
// The Questions step after the story: the details the case still needs, one at a time. Starting
// writes the list with the AI, so it needs AI-processing consent.
// The evidence step after the questions: proof suggested from the story and answers. Starting asks
// the AI once (consent needed); reading and "I don't have this" never do.
// A manual record of physical or externally held evidence, independent of AI processing.
router.use("/cases/:caseId/timeline-events", clientTimeline);
router.get("/cases/:caseId/evidence/references", asyncHandler(ClientCaseCtrl.listEvidenceReferences));
router.post("/cases/:caseId/evidence/references", asyncHandler(ClientCaseCtrl.addEvidenceReference));
router.patch("/cases/:caseId/evidence/references/:referenceId", asyncHandler(ClientCaseCtrl.updateEvidenceReference));
router.get("/cases/:caseId/evidence/drafts", asyncHandler(ClientCaseCtrl.listEvidenceDrafts));
router.post("/cases/:caseId/evidence/drafts", asyncHandler(ClientCaseCtrl.startEvidenceDraft));
router.post("/cases/:caseId/evidence/drafts/:draftId/uploaded", asyncHandler(ClientCaseCtrl.uploadedEvidenceDraft));
router.get("/cases/:caseId/evidence/drafts/:draftId/url", asyncHandler(ClientCaseCtrl.evidenceDraftUrl));
router.patch("/cases/:caseId/evidence/drafts/:draftId/note", asyncHandler(ClientCaseCtrl.setEvidenceDraftNote));
router.put("/cases/:caseId/evidence/drafts/:draftId/answer", asyncHandler(ClientCaseCtrl.answerEvidenceDraft));
router.post("/cases/:caseId/evidence/drafts/:draftId/confirm", asyncHandler(ClientCaseCtrl.confirmEvidenceDraft));
router.delete("/cases/:caseId/evidence/drafts/:draftId", asyncHandler(ClientCaseCtrl.removeEvidenceDraft));
router.get("/cases/:caseId/evidence-suggestions", asyncHandler(ClientCaseCtrl.evidence));
router.post("/cases/:caseId/evidence-suggestions", requireClientIntake, requireConsent("AI_PROCESSING"), evidenceLimiter, asyncHandler(ClientCaseCtrl.startEvidence));
router.patch("/cases/:caseId/evidence-suggestions/:suggestionId", asyncHandler(ClientCaseCtrl.dismissEvidence));
// Done reads the case again (the intake reading), so it needs AI-processing consent.
router.post("/cases/:caseId/evidence/done", requireClientIntake, requireConsent("AI_PROCESSING"), asyncHandler(ClientCaseCtrl.evidenceDone));
// The case map (the Graph tab): documents, photos, missing items and dates with a status each, plus the
// document graph's links. Graphify off or failing still returns the items. The visit stamp marks what's New.
router.get("/cases/:caseId/map", asyncHandler(ClientCaseMapCtrl.caseMap));
router.post("/cases/:caseId/map/visit", asyncHandler(ClientCaseMapCtrl.markVisit));
// The client's own note on a document: no AI involved.
// The document graph (ilovelawyer-graphify): which of the case's documents are linked, and why. Ahead of the
// /documents/:documentId routes so "graph" is never read as a document id. 404 GRAPHIFY_DISABLED while it's off.
router.get("/cases/:caseId/documents/graph", asyncHandler(ClientDocumentGraphCtrl.caseGraph));
router.get("/cases/:caseId/documents/:documentId/local-graph", asyncHandler(ClientDocumentGraphCtrl.localGraph));
router.get("/cases/:caseId/documents/:documentId/connections", asyncHandler(ClientDocumentGraphCtrl.connections));
router.patch("/cases/:caseId/document-links/:linkId", asyncHandler(ClientDocumentGraphCtrl.setLinkHidden));
router.get("/cases/:caseId/documents/folders", asyncHandler(ClientCaseCtrl.listDocumentFolders));
router.post("/cases/:caseId/documents/folders", asyncHandler(ClientCaseCtrl.createDocumentFolder));
router.patch("/cases/:caseId/documents/category", asyncHandler(ClientCaseCtrl.categorizeDocuments));
router.post("/cases/:caseId/documents/:documentId/note-review", asyncHandler(ClientCaseCtrl.reviewNote));
router.patch("/cases/:caseId/documents/:documentId/note", asyncHandler(ClientCaseCtrl.setDocumentNote));
// B6: lawyers' comments on the case's documents, and the client's answer to one.
router.get("/cases/:caseId/document-comments", asyncHandler(ClientCaseCtrl.documentComments));
router.post("/cases/:caseId/documents/:documentId/comments", asyncHandler(ClientCaseCtrl.replyToDocumentComment));
// A plain read, for the case page's "questions left" banner: never writes a list or asks the AI.
router.get("/cases/:caseId/questions", asyncHandler(ClientCaseCtrl.questions));
router.post("/cases/:caseId/questions", requireClientIntake, requireConsent("AI_PROCESSING"), questionsLimiter, asyncHandler(ClientCaseCtrl.startQuestions));
// An answer may ask the AI whether it's complete, so it needs the same consent; a skip asks nothing,
// but the questions are an AI step all the same.
router.post("/cases/:caseId/questions/answer", requireClientIntake, requireConsent("AI_PROCESSING"), answersLimiter, asyncHandler(ClientCaseCtrl.answerQuestion));
router.post("/cases/:caseId/questions/conversation", requireClientIntake, requireConsent("AI_PROCESSING"), answersLimiter, asyncHandler(ClientCaseCtrl.converse));
router.post("/cases/:caseId/questions/skip", requireClientIntake, requireConsent("AI_PROCESSING"), answersLimiter, asyncHandler(ClientCaseCtrl.skipQuestion));
router.get("/cases/:caseId", asyncHandler(ClientCaseCtrl.get));
router.patch("/cases/:caseId", asyncHandler(ClientCaseCtrl.update));
router.put("/cases/:caseId/chosen-lawyer", asyncHandler(ClientCaseCtrl.chooseLawyer));
router.delete("/cases/:caseId", asyncHandler(ClientCaseCtrl.remove));
router.post("/cases/:caseId/archive", asyncHandler(ClientCaseCtrl.archive));
router.post("/cases/:caseId/unarchive", asyncHandler(ClientCaseCtrl.unarchive));
router.get("/cases/:caseId/messages", asyncHandler(ClientCaseCtrl.listMessages));
router.post("/cases/:caseId/messages", requireClientIntake, chatLimiter, requireConsent("AI_PROCESSING"), asyncHandler(ClientCaseCtrl.sendMessage));
// Stop an answer and delete a message (#568). Neither asks the AI anything,
// so neither needs AI-processing consent.
router.post("/cases/:caseId/messages/:messageId/cancel", asyncHandler(ClientCaseCtrl.cancelMessage));
router.post("/cases/:caseId/messages/:messageId/add", requireClientIntake, chatLimiter, requireConsent("AI_PROCESSING"), asyncHandler(ClientCaseCtrl.addMessage));
router.delete("/cases/:caseId/messages/:messageId", asyncHandler(ClientCaseCtrl.deleteMessage));
router.post("/cases/:caseId/voice-messages/presign", requireClientIntake, asyncHandler(ClientCaseCtrl.presignVoiceMessage));
router.post("/cases/:caseId/voice-messages", requireClientIntake, chatLimiter, requireConsent("AI_PROCESSING"), asyncHandler(ClientCaseCtrl.sendVoiceMessage));
router.post("/cases/:caseId/documents/presign", asyncHandler(ClientCaseCtrl.presignDocument));
router.post("/cases/:caseId/documents", asyncHandler(ClientCaseCtrl.addDocument));
// The Documents tab's row actions (#574). Retry reads the file again like an upload does, so like
// an upload it needs no AI-processing consent.
router.delete("/cases/:caseId/documents/:documentId", asyncHandler(ClientCaseCtrl.removeDocument));
router.get("/cases/:caseId/documents/:documentId/url", asyncHandler(ClientCaseCtrl.documentUrl));
router.get("/cases/:caseId/documents/:documentId/video-analysis", asyncHandler(ClientCaseCtrl.videoAnalysisStatus));

// The same uploads and nested folders as the lawyer app (ClientUploadSvc): batch presign/confirm,
// large files in parts, no size limit. The single-file routes above stay for the mobile app.
router.post("/cases/:caseId/uploads/presign", asyncHandler(ClientUploadCtrl.presign));
router.post("/cases/:caseId/uploads/multipart/complete", asyncHandler(ClientUploadCtrl.completeMultipart));
router.post("/cases/:caseId/uploads/cancel", asyncHandler(ClientUploadCtrl.cancel));
router.post("/cases/:caseId/uploads/confirm", asyncHandler(ClientUploadCtrl.confirm));
router.post("/cases/:caseId/documents/move", asyncHandler(ClientUploadCtrl.moveDocuments));
router.get("/cases/:caseId/folders", asyncHandler(ClientUploadCtrl.listFolders));
router.get("/cases/:caseId/folders/archived", asyncHandler(ClientUploadCtrl.listArchivedFolders));
router.post("/cases/:caseId/folders", asyncHandler(ClientUploadCtrl.createFolder));
router.post("/cases/:caseId/folders/tree", asyncHandler(ClientUploadCtrl.createFolderTree));
router.get("/cases/:caseId/folders/:folderId/path", asyncHandler(ClientUploadCtrl.folderPath));
router.patch("/cases/:caseId/folders/:folderId", asyncHandler(ClientUploadCtrl.updateFolder));
router.post("/cases/:caseId/folders/:folderId/archive", asyncHandler(ClientUploadCtrl.archiveFolder));
router.post("/cases/:caseId/folders/:folderId/unarchive", asyncHandler(ClientUploadCtrl.unarchiveFolder));
router.delete("/cases/:caseId/folders/:folderId", asyncHandler(ClientUploadCtrl.deleteFolder));
router.post("/cases/:caseId/documents/:documentId/retry", asyncHandler(ClientCaseCtrl.retryDocument));
// The Overview tab (#45/#572): a client-shaped summary, read for free and regenerated through a
// small job of its own — see ClientOverviewSvc. Generate reads documents already on the case, so
// it needs AI-processing consent like the chat does; the GET is a plain read and doesn't.
router.get("/cases/:caseId/overview", asyncHandler(ClientCaseCtrl.overview));
router.post("/cases/:caseId/overview/generate", requireClientAi, requireConsent("AI_PROCESSING"), asyncHandler(ClientCaseCtrl.generateOverview));
// The Intake tab (docs/plans/client-side-compressed-meteor.md): the Overview's traceable,
// secretary-shaped replacement. Both tabs run side by side until the client app has moved over.
router.get("/cases/:caseId/intake", asyncHandler(ClientCaseCtrl.intake));
// The client's own wording of the summary (B2). No AI runs, so no AI consent.
router.put("/cases/:caseId/intake/summary", asyncHandler(ClientCaseCtrl.editIntakeSummary));
router.post("/cases/:caseId/intake/refresh", requireClientIntake, requireConsent("AI_PROCESSING"), asyncHandler(ClientCaseCtrl.refreshIntake));
// "Download case summary" (ilovelawyer-client#137): the stored intake as a PDF. A plain read — no AI,
// no credits, so no AI consent — but each one renders a PDF, so a client gets a bounded number.
router.get("/cases/:caseId/export", caseSummaryLimiter, asyncHandler(ClientCaseCtrl.exportSummary));
router.post("/cases/:caseId/top-ups", asyncHandler(ClientCaseCtrl.topUpGone));
// A GET, but it asks Jev about the case, so it needs AI-processing consent like the chat does.
router.get("/cases/:caseId/lawyer-readiness", requireClientAi, requireConsent("AI_PROCESSING"), asyncHandler(ClientCaseCtrl.lawyerReadiness));
// #159: the case's open evidence gaps, plus CW's pick of which to ask for next — a GET, but it
// calls CW for the suggestion, same AI-consent reasoning as lawyer-readiness above.
router.get("/cases/:caseId/missing-evidence", requireClientAi, requireConsent("AI_PROCESSING"), asyncHandler(ClientCaseCtrl.missingEvidence));

// The lawyer marketplace: verified lawyers taking requests, filtered and sorted.
// Email import (EPIC #982): the client's own Gmail, read-only. Nothing read here is stored.
// Everything but Disconnect needs the client's email-import consent (#989), given before they
// connect; withdrawing it disconnects Gmail.
router.post("/gmail/connect", emailImportConsent, asyncHandler(ClientGmailCtrl.connect));
router.delete("/gmail", asyncHandler(ClientGmailCtrl.disconnect));
router.get("/gmail/messages", emailImportConsent, gmailLimiter, asyncHandler(ClientGmailCtrl.search));
router.get("/gmail/messages/:messageId", emailImportConsent, gmailLimiter, asyncHandler(ClientGmailCtrl.message));
router.get("/gmail/messages/:messageId/attachments/:partId/download", emailImportConsent, gmailLimiter, asyncHandler(ClientGmailCtrl.downloadAttachment));
// Adding an email to a case (#986/#987): the email as a PDF and/or chosen attachments, each a
// case document. Like an upload, it needs no AI-processing consent.
router.post("/cases/:caseId/evidence/drafts/gmail", emailImportConsent, gmailLimiter, asyncHandler(ClientGmailCtrl.stageEvidence));
router.post("/cases/:caseId/gmail-imports", emailImportConsent, gmailLimiter, asyncHandler(ClientGmailCtrl.importToCase));
// "Suggest by AI" (#984): Intake searches the inbox for the case and ranks what it finds. Sends
// email headers and previews to the AI, so it needs AI-processing consent, and each run is an AI
// call plus up to ~45 Gmail reads, so it has its own tighter limit.
router.post("/cases/:caseId/gmail-suggestions", requireClientAi, emailImportConsent, requireConsent("AI_PROCESSING"), gmailSuggestLimiter, asyncHandler(ClientGmailCtrl.suggestForCase));

router.get("/lawyers", requireClientRequests, asyncHandler(ClientLawyerCtrl.list));
router.get("/lawyers/:id", requireClientRequests, asyncHandler(ClientLawyerCtrl.get));

// Asking for a lawyer on one of the client's cases (the UK client-to-lawyer hand-off).
router.post("/cases/:caseId/consultation-consent-scope", requireClientRequests, asyncHandler(ClientRequestCtrl.scope));
router.get("/cases/:caseId/consultation-preview", asyncHandler(ClientRequestCtrl.preview));
// The files that won't (or may not) reach the lawyer, for every tenant's request form (ilovelawyer-client#316).
router.get("/cases/:caseId/excluded-documents", asyncHandler(ClientRequestCtrl.excludedDocuments));
router.get("/lawyer-requests/consent", asyncHandler(ClientRequestCtrl.consent));
router.get("/lawyer-requests/eligibility", requireClientRequests, asyncHandler(ClientRequestCtrl.eligibility));
// The named Korean request uses a catalogue-only brief. Other sites generate a brief with AI.
const requestAiConsent = requireConsent("AI_PROCESSING");
router.post("/lawyer-requests", requireClientRequests, (req, res, next) => clientWorkspaceOf(req).tenantCode === "KR" ? next() : requestAiConsent(req, res, next), asyncHandler(ClientRequestCtrl.create));
router.post("/lawyer-requests/:id/approval-consents", requireClientRequests, asyncHandler(ClientRequestCtrl.approvalConsents));
router.get("/lawyer-requests", asyncHandler(ClientRequestCtrl.list));
router.get("/lawyer-requests/:id", asyncHandler(ClientRequestCtrl.get));
router.post("/lawyer-requests/:id/withdraw", asyncHandler(ClientRequestCtrl.withdraw));
// Answering a lawyer's quote. Quotes are removed: accepting, rejecting, confirming and declining one
// answer 409 QUOTATIONS_REMOVED. Paying one that was already accepted still works (below).
router.post("/lawyer-requests/:id/confirm", quotationsRemoved);
router.post("/lawyer-requests/:id/decline", quotationsRemoved);
router.post("/lawyer-requests/:id/quotations/:quotationId/accept", quotationsRemoved);
router.post("/lawyer-requests/:id/quotations/:quotationId/reject", quotationsRemoved);
// Paying a quotation the client accepted before: a Stripe PaymentIntent; paying engages the request.
router.post("/lawyer-requests/:id/quotations/:quotationId/payment", asyncHandler(ClientRequestCtrl.payQuotation));
router.get("/lawyer-requests/:id/payment", asyncHandler(ClientRequestCtrl.payment));
// The client's side of closing the engagement, and rating the lawyer afterwards (#519).
router.post("/lawyer-requests/:id/end", asyncHandler(ClientRequestCtrl.end));
// The lawyer said the work is finished: the client confirms it (the engagement closes) or says it isn't.
router.post("/lawyer-requests/:id/completion/confirm", asyncHandler(ClientRequestCtrl.confirmCompletion));
router.post("/lawyer-requests/:id/completion/decline", asyncHandler(ClientRequestCtrl.declineCompletion));
router.post("/lawyer-requests/:id/feedback", asyncHandler(ClientRequestCtrl.feedback));
// The engagement thread with the lawyer (#517).
router.get("/lawyer-requests/:id/messages", asyncHandler(ClientRequestCtrl.messages));
router.post("/lawyer-requests/:id/messages", asyncHandler(ClientRequestCtrl.postMessage));
router.post("/lawyer-requests/:id/messages/read", asyncHandler(ClientRequestCtrl.readMessages));
router.get("/lawyer-requests/:id/evidence/eligible", asyncHandler(ClientRequestCtrl.eligibleEvidence));
router.get("/lawyer-requests/:id/evidence", asyncHandler(ClientRequestCtrl.evidence));
router.get("/lawyer-requests/:id/evidence/:shareId/file", asyncHandler(ClientRequestCtrl.evidenceFile));
router.post("/lawyer-requests/:id/evidence/:shareId/withdraw", asyncHandler(ClientRequestCtrl.withdrawEvidence));

// A client inviting their own lawyer onto a case (client-invites-own-lawyer), by link or email.
router.use("/lawyer-invites", caseLawyerInviteRoute);

export default router;

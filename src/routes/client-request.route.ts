import express from "express";
import asyncHandler from "../utils/async-handler";
import validSession from "../middleware/valid-session.middleware";
import resolveOrganization from "../middleware/resolve-organization.middleware";
import quotationsRemoved from "../middleware/quotations-removed.middleware";
import ClientRequestLawyerCtrl from "../controllers/client-request-lawyer.controller";

// The lawyer app's side of the UK client-to-lawyer hand-off (#511, #512). The client app's side is
// /client/lawyer-requests (client.route.ts). Same rows.
const router = express.Router();

router.use(validSession, asyncHandler(resolveOrganization));

router.get("/", asyncHandler(ClientRequestLawyerCtrl.list));
router.get("/:id", asyncHandler(ClientRequestLawyerCtrl.get));
router.post("/:id/claim", asyncHandler(ClientRequestLawyerCtrl.claim));
// The lawyer approves the case: the client chose them, so this engages the request. No quote.
router.post("/:id/approve", asyncHandler(ClientRequestLawyerCtrl.approve));
router.post("/:id/pass", asyncHandler(ClientRequestLawyerCtrl.pass));
// The conflict check and giving it back (#512).
router.get("/:id/parties", asyncHandler(ClientRequestLawyerCtrl.parties));
router.post("/:id/release", asyncHandler(ClientRequestLawyerCtrl.release));
// Quotes are removed: these answer 409 QUOTATIONS_REMOVED (the quote, and the quotation in steps:
// a draft, sending it, and taking it back).
router.post("/:id/quote", quotationsRemoved);
router.put("/:id/quotation", quotationsRemoved);
router.post("/:id/quotation/send", quotationsRemoved);
router.post("/:id/quotation/withdraw", quotationsRemoved);
// Retrying the per-case fee after the card was declined and updated (#513). Only requests accepted
// before quotation payments have one.
router.post("/:id/charge/retry", asyncHandler(ClientRequestLawyerCtrl.retryCharge));
// "Copy to my workspace" (#514), retired: always 410 COPY_RETIRED, since every engagement now seeds
// the lawyer their own Case. Kept mounted so an older lawyer app gets that answer, not a 404.
router.post("/:id/copy", asyncHandler(ClientRequestLawyerCtrl.copy));
// The client's intake package (ADR 0018): the full CaseIntake, the transcript and the
// documents, once engaged. Read-only; every read is audited.
router.get("/:id/intake-package", asyncHandler(ClientRequestLawyerCtrl.intakePackage));
// B6: comments on the client's documents (UK and PH; 409 DOCUMENT_COMMENTS_UNAVAILABLE on KR).
router.get("/:id/document-comments", asyncHandler(ClientRequestLawyerCtrl.documentComments));
router.post("/:id/documents/:documentId/comments", asyncHandler(ClientRequestLawyerCtrl.addDocumentComment));
// The client's payment for the lawyer's quote, as the lawyer's invoice. Engaged or closed.
router.get("/:id/invoice", asyncHandler(ClientRequestLawyerCtrl.invoice));
// The engagement's AI budget meter (#515).
router.get("/:id/ai-budget", asyncHandler(ClientRequestLawyerCtrl.aiBudget));
// Buying an AI top-up pack for it, once the lawyer approves the charge (#516).
router.post("/:id/ai-top-ups", asyncHandler(ClientRequestLawyerCtrl.topUp));
// The engagement thread with the client (#517). The client's side is /client/lawyer-requests/:id/messages.
router.get("/:id/messages", asyncHandler(ClientRequestLawyerCtrl.messages));
router.post("/:id/messages", asyncHandler(ClientRequestLawyerCtrl.postMessage));
router.post("/:id/messages/read", asyncHandler(ClientRequestLawyerCtrl.readMessages));
router.get("/:id/evidence", asyncHandler(ClientRequestLawyerCtrl.evidence));
router.get("/:id/evidence/:shareId/file", asyncHandler(ClientRequestLawyerCtrl.evidenceFile));
// The lawyer's side of closing the engagement (#519). The client's side is /client/lawyer-requests/:id/end.
router.post("/:id/close", asyncHandler(ClientRequestLawyerCtrl.close));

export default router;

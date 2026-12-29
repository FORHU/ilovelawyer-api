import Joi from "joi";
import {
  CLIENT_REQUEST_NOTE_MAX_LENGTH,
  CLIENT_REQUEST_PASS_NOTE_MAX_LENGTH,
  CLIENT_REQUEST_CURRENCIES,
  CLIENT_REQUEST_QUOTE_MAX_MINOR_ANY,
  CLIENT_REQUEST_QUOTE_MESSAGE_MAX_LENGTH,
  CLIENT_REQUEST_RELEASE_NOTE_MAX_LENGTH,
  ENGAGEMENT_COMPLETION_DECLINE_MAX_LENGTH,
} from "../constants/client-request.constants";
import { CLOSE_OUTCOMES, PASS_REASONS, QUOTE_TYPES, RELEASE_REASONS } from "../types/client-handoff";

const approvalEnvelope = Joi.object({sharingVersion:Joi.string().required(), purposes:Joi.array().items(Joi.string().max(40)).max(5).unique().required(), scopeToken:Joi.string().max(4096).required()});
const selection = { lawyerId:Joi.string().uuid().required(), sharedDocumentIds:Joi.array().items(Joi.string().uuid()).unique().required(), shareConversation:Joi.boolean().strict().required(), summaryVersion:Joi.string().hex().length(64).required() };
export const scopeSchema = Joi.object({...selection, requestId:Joi.string().uuid(), consentVersion:Joi.string().required(), sharingVersion:Joi.string().required()});
export const renewalSchema = Joi.object({...selection,expectedGenerationId:Joi.string().uuid().required(),approvalConsent:approvalEnvelope.required()});
export const createClientRequestSchema = Joi.object({
  caseId: Joi.string().uuid().required(),
  note: Joi.string().trim().allow("").max(CLIENT_REQUEST_NOTE_MAX_LENGTH).optional(),
  consentVersion: Joi.string().required(),
  approvalConsent: approvalEnvelope,
  // Not `valid(true)`: false gets its own CONSENT_REQUIRED answer from the service.
  consentAccepted: Joi.boolean().required(),
  sharedDocumentIds: Joi.array().items(Joi.string().uuid()).unique(),
  summaryVersion: Joi.string().hex().length(64),
  shareConversation: Joi.boolean().strict(),
  conflictNames: Joi.array().items(Joi.string().trim().max(120)).max(20),
  sharing: Joi.object({
    version: Joi.string().required(), purposes: Joi.array().items(Joi.string().max(40)).max(5).unique().required(),
    names: Joi.array().items(Joi.string().trim().allow("").max(120)).max(20).required(),
  }).optional(),
  // Asking one lawyer by name, from the marketplace (with the direct consent version).
  lawyerId: Joi.string().uuid().optional(),
});

/** GET /client/lawyer-requests/consent: `direct` for asking one lawyer by name. */
export const approvalConsentSchema = Joi.object({ lawyerId: Joi.string().uuid().required(), version: Joi.string().required(), purposes: Joi.array().length(2).items(Joi.string()).unique().required() });

export const clientRequestConsentSchema = Joi.object({
  requestId: Joi.string().uuid(),
  selective: Joi.boolean().default(false),
  direct: Joi.boolean().default(false),
});

export const clientRequestEligibilitySchema = Joi.object({
  caseId: Joi.string().uuid().required(),
});

export const listClientRequestsSchema = Joi.object({
  caseId: Joi.string().uuid().optional(),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
});

/** GET /client-requests: the lawyer app's inbox, the ones they hold, and the ones that ended. */
export const listLawyerClientRequestsSchema = Joi.object({
  view: Joi.string().valid("inbox", "mine", "history").default("inbox"),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
});

/** POST /client-requests/:id/pass: why the lawyer is passing. Both optional; the body may be absent. */
export const passClientRequestSchema = Joi.object({
  reason: Joi.string()
    .valid(...PASS_REASONS)
    .optional(),
  note: Joi.string().trim().allow("").max(CLIENT_REQUEST_PASS_NOTE_MAX_LENGTH).optional(),
});

/** POST /client-requests/:id/release: why the lawyer is giving it back. */
export const releaseClientRequestSchema = Joi.object({
  reason: Joi.string()
    .valid(...RELEASE_REASONS)
    .required(),
  note: Joi.string().trim().allow("").max(CLIENT_REQUEST_RELEASE_NOTE_MAX_LENGTH).optional(),
});

/** POST /client-requests/:id/approve: the lawyer's own tick that they have checked for a conflict. It
 * must be true: approving without it is refused. Recorded in the audit log only. */
export const approveClientRequestSchema = Joi.object({
  expectedGenerationId: Joi.string().uuid(),
  noConflict: Joi.boolean().valid(true).required().messages({ "any.only": "Confirm you have checked for a conflict before approving.", "any.required": "Confirm you have checked for a conflict before approving." }),
});

/** PUT /client-requests/:id/quotation (a draft) and POST /client-requests/:id/quote (draft and send
 * in one). In the lawyer's site's currency (GBP on UK, KRW on KR), which the service checks. `amount` is what the client pays; the platform fee
 * is deducted from it and the lawyer receives the rest. A first consultation may be free
 * (0); the service refuses a fixed fee of 0. `expiresAt` is the lawyer's: the client accepts and pays
 * before it. */
export const quoteClientRequestSchema = Joi.object({
  type: Joi.string()
    .valid(...QUOTE_TYPES)
    .required(),
  amount: Joi.object({
    amountMinor: Joi.number().integer().min(0).max(CLIENT_REQUEST_QUOTE_MAX_MINOR_ANY).required(),
    currency: Joi.string().valid(...CLIENT_REQUEST_CURRENCIES).required(),
  }).required(),
  message: Joi.string().trim().min(1).max(CLIENT_REQUEST_QUOTE_MESSAGE_MAX_LENGTH).required(),
  expiresAt: Joi.date().iso().required(),
});

/** POST /client-requests/:id/quote, the one-step form older lawyer apps still use: the same, but
 * `expiresAt` may be left out (they predate it), and the service gives it a default. */
export const legacyQuoteClientRequestSchema = quoteClientRequestSchema.keys({ expiresAt: Joi.date().iso().optional() });

/** POST /client/lawyer-requests/:id/quotations/:quotationId/accept. */
export const acceptQuotationSchema = Joi.object({
  disclosureAcknowledged: Joi.boolean().required(),
});

/** POST /client/lawyer-requests/:id/quotations/:quotationId/payment. "decline" asks the dummy
 * provider to refuse, for testing the app's failure screen; Stripe ignores it. */
export const payQuotationSchema = Joi.object({
  testOutcome: Joi.string().valid("decline").optional(),
});

/** POST /client/lawyer-requests/:id/confirm. Not `valid(true)`: false gets its own
 * DISCLOSURE_NOT_ACKNOWLEDGED answer from the service. */
export const confirmClientRequestSchema = Joi.object({
  disclosureAcknowledged: Joi.boolean().required(),
  // Several lawyers: whose quote (LawyerRequestForClient.lawyers[].claimId, or its quotation's id).
  // Optional when there's one.
  claimId: Joi.string().trim().optional(),
  quotationId: Joi.string().trim().optional(),
});

/** POST /client/lawyer-requests/:id/decline. */
export const declineClientRequestSchema = Joi.object({
  reason: Joi.string().trim().allow("").max(500).optional(),
  claimId: Joi.string().trim().optional(),
});

/** POST /client-requests/:id/close (lawyer). A paid engagement closes with an `outcome` (the service
 * refuses one without: CLOSE_OUTCOME_REQUIRED). WORK_FINISHED asks the client to confirm, with `note`
 * as the lawyer's note to them. CANT_CONTINUE is a Lawyer Exit (#972): why, and
 * whether any work was done; with work done, what the lawyer claims for it (at most their share) and a
 * short explanation. `note` on a Lawyer Exit is kept for ilovelawyer staff only. */
export const closeClientRequestSchema = Joi.object({
  outcome: Joi.string()
    .valid(...CLOSE_OUTCOMES)
    .optional(),
  note: Joi.string().trim().allow("").max(1000).optional(),
  reason: Joi.when("outcome", {
    is: "CANT_CONTINUE",
    then: Joi.string()
      .valid(...RELEASE_REASONS)
      .required(),
    otherwise: Joi.forbidden(),
  }),
  workDone: Joi.when("outcome", { is: "CANT_CONTINUE", then: Joi.boolean().required(), otherwise: Joi.forbidden() }),
  claimed: Joi.when("workDone", {
    is: true,
    then: Joi.object({
      amountMinor: Joi.number().integer().min(1).max(CLIENT_REQUEST_QUOTE_MAX_MINOR_ANY).required(),
      currency: Joi.string().valid(...CLIENT_REQUEST_CURRENCIES).required(),
    }).required(),
    otherwise: Joi.forbidden(),
  }),
  claimNote: Joi.when("workDone", { is: true, then: Joi.string().trim().min(1).max(CLIENT_REQUEST_RELEASE_NOTE_MAX_LENGTH).required(), otherwise: Joi.forbidden() }),
});

/** POST /client/lawyer-requests/:id/completion/decline: what's left, for the lawyer. */
export const declineCompletionSchema = Joi.object({
  reason: Joi.string().trim().min(1).max(ENGAGEMENT_COMPLETION_DECLINE_MAX_LENGTH).required(),
});

/** POST /client/lawyer-requests/:id/end (client). */
export const endClientRequestSchema = Joi.object({
  reason: Joi.string().trim().allow("").max(1000).optional(),
});

/** POST /client-requests/:id/ai-top-ups (#516): which pack, and the lawyer's explicit approval of
 * the charge. Nothing is ever topped up without it. */
export const aiTopUpSchema = Joi.object({
  // Which packs exist is the tenant's (LawyerPricingSvc): an unknown one is refused when buying.
  packId: Joi.string().trim().min(1).max(32).required(),
  approved: Joi.boolean().valid(true).required().messages({ "any.only": "Approve the charge to buy a top-up." }),
});

/** POST /client/lawyer-requests/:id/feedback. */
export const feedbackClientRequestSchema = Joi.object({
  rating: Joi.number().integer().min(1).max(5).required(),
  comment: Joi.string().trim().allow("").max(2000).optional(),
});

/** GET /client-requests/:id/messages and /client/lawyer-requests/:id/messages (#517): oldest first.
 * The client names the lawyer's thread with `claimId` (one per lawyer since phase 5b); left out, it's
 * the hired lawyer's. */
export const listEngagementMessagesSchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(200).default(100),
  claimId: Joi.string().uuid().optional(),
});

/** POST /client/lawyer-requests/:id/messages and .../messages/read: which lawyer's thread, as above. */
export const engagementThreadSchema = Joi.object({
  claimId: Joi.string().uuid().optional(),
});

export const lawyerMatterBindingSchema = engagementThreadSchema.keys({ caseId: Joi.string().uuid() }).and("caseId", "claimId");

/** POST .../messages (#517). The lawyer sends text; the client may also share a case document, once
 * that lawyer is hired. */
/** B6: the engaged lawyer's comment on one of the client's documents. */
export const documentCommentSchema = Joi.object({
  body: Joi.string().trim().min(1).max(2000).required(),
});

export const postEngagementMessageSchema = Joi.object({
  body: Joi.string().trim().allow("").max(5000).optional(),
  documentId: Joi.string().uuid().optional(),
  expectedRevisionId: Joi.string().hex().length(64).optional(),
});

export const engagementEvidencePageSchema = Joi.object<{ cursor?: string; limit: number }>({
  cursor: Joi.string().uuid().optional(),
  limit: Joi.number().integer().min(1).max(25).default(15),
});

export const studioEvidencePageSchema = engagementEvidencePageSchema.keys({
  cursor: Joi.string().pattern(/^[0-9a-f]{64}$/).optional(),
});

export const withdrawEvidenceSchema = Joi.object<{ expectedGrantId: string }>({
  expectedGrantId: Joi.string().uuid().required(),
});

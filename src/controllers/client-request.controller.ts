import { Request, Response } from "express";
import type { ObjectSchema } from "joi";
import prisma from "../lib/prisma";
import { KR_SCOPED_CONSENT } from "../markets/kr/consultation";
import { issueScope, renewalContext, renewScoped } from "../markets/kr/scoped-consent";
import { renewalSchema, scopeSchema } from "../validation/client-request.validation";
import { consultationPreview, excludedDocuments } from "../services/consultation-disclosure.service";
import ClientRequestSvc from "../services/client-request.service";
import ClientRequestNotifySvc from "../services/client-request-notify.service";
import QuotationPaymentSvc from "../services/quotation-payment.service";
import EngagementMessageSvc from "../services/engagement-message.service";
import EngagementEvidenceSvc, { type EvidenceActor } from "../services/engagement-evidence.service";
import HttpError from "../utils/http-error";
import { clientWorkspaceOf } from "../middleware/require-client-account.middleware";
import {
  engagementEvidencePageSchema,
  withdrawEvidenceSchema,
  approvalConsentSchema,
  clientRequestConsentSchema,
  clientRequestEligibilitySchema,
  acceptQuotationSchema,
  confirmClientRequestSchema,
  payQuotationSchema,
  createClientRequestSchema,
  declineClientRequestSchema,
  declineCompletionSchema,
  endClientRequestSchema,
  feedbackClientRequestSchema,
  listClientRequestsSchema,
  listEngagementMessagesSchema,
  engagementThreadSchema,
  postEngagementMessageSchema,
} from "../validation/client-request.validation";

function evidenceActor(req: Request): EvidenceActor {
  const workspace = clientWorkspaceOf(req);
  return { side: "CLIENT", userId: req.user.userId, organizationId: workspace.id, tenantCode: workspace.tenantCode };
}

function validate<T>(schema: ObjectSchema<T>, input: unknown, code?:string): T {
  const { error, value } = schema.validate(input, { stripUnknown: true, convert: true });
  if (error) throw new HttpError(error.message, 400, code);
  return value;
}

/** The client app's lawyer requests (/api/client/lawyer-requests). requireClientAccount has set
 * the request's workspace to the client's personal workspace. */
export default class ClientRequestCtrl {
  static async preview(req: Request, res: Response) {
    res.json(await consultationPreview(clientWorkspaceOf(req), req.params.caseId));
  }

  static async excludedDocuments(req: Request, res: Response) {
    res.json(await excludedDocuments(clientWorkspaceOf(req), req.params.caseId));
  }

  static async scope(req:Request,res:Response) {
    res.json(await issueScope(clientWorkspaceOf(req),req.user.userId,req.params.caseId,validate(scopeSchema,req.body)));
  }

  static async consent(req: Request, res: Response) {
    const { direct, selective, requestId } = validate(clientRequestConsentSchema, req.query);
    // In the client's site's words (Korean on KR).
    const ws = clientWorkspaceOf(req);
    if (requestId) {
      if (!direct || !selective) throw new HttpError("Consultation unavailable",404);
      await renewalContext(prisma,ws,req.user.userId,requestId);
    }
    res.status(200).json(ClientRequestSvc.consent(direct, ws.tenantCode, selective, !!requestId));
  }

  static async eligibility(req: Request, res: Response) {
    const { caseId } = validate(clientRequestEligibilitySchema, req.query);
    res.status(200).json(await ClientRequestSvc.eligibility(clientWorkspaceOf(req), caseId));
  }

  static async create(req: Request, res: Response) {
    const input = validate(createClientRequestSchema, req.body, req.body?.consentVersion === KR_SCOPED_CONSENT || req.body?.approvalConsent ? "CONSENT_REQUIRED" : undefined);
    res.status(201).json(await ClientRequestSvc.create(clientWorkspaceOf(req), req.user.userId, input, req.get("Idempotency-Key")));
  }

  static async list(req: Request, res: Response) {
    const query = validate(listClientRequestsSchema, req.query);
    res.status(200).json(await ClientRequestSvc.list(req.user.userId, query));
  }

  static async get(req: Request, res: Response) {
    res.status(200).json(await ClientRequestSvc.get(req.user.userId, req.params.id));
  }

  static async approvalConsents(req: Request, res: Response) {
    if (clientWorkspaceOf(req).tenantCode !== "KR") throw new HttpError("Unavailable", 404);
    if (["approvalConsent","expectedGenerationId","sharedDocumentIds","shareConversation","summaryVersion"].some(k=>k in (req.body ?? {}))) {
      const body = validate(renewalSchema,req.body,"CONSENT_REQUIRED");
      const changed = await renewScoped(clientWorkspaceOf(req), req.user.userId, req.params.id, body);
      if (changed) ClientRequestNotifySvc.approvalConsentUpdated(req.params.id, body.lawyerId);
      res.json(await ClientRequestSvc.get(req.user.userId,req.params.id));
      return;
    }
    const body = validate(approvalConsentSchema, req.body);
    res.status(200).json(await ClientRequestSvc.approvalConsents(req.user.userId, req.params.id, body));
  }

  static async confirm(req: Request, res: Response) {
    const body = validate(confirmClientRequestSchema, req.body ?? {});
    res.status(200).json(await ClientRequestSvc.confirm(req.user.userId, req.params.id, body));
  }

  static async decline(req: Request, res: Response) {
    const body = validate(declineClientRequestSchema, req.body ?? {});
    res.status(200).json(await ClientRequestSvc.decline(req.user.userId, req.params.id, body));
  }

  /** POST /client/lawyer-requests/:id/quotations/:quotationId/accept */
  static async acceptQuotation(req: Request, res: Response) {
    const body = validate(acceptQuotationSchema, req.body ?? {});
    res.status(200).json(await ClientRequestSvc.accept(req.user.userId, req.params.id, req.params.quotationId, body));
  }

  /** POST /client/lawyer-requests/:id/quotations/:quotationId/reject */
  static async rejectQuotation(req: Request, res: Response) {
    const body = validate(declineClientRequestSchema, req.body ?? {});
    res.status(200).json(await ClientRequestSvc.reject(req.user.userId, req.params.id, req.params.quotationId, { reason: body.reason }));
  }

  /** POST /client/lawyer-requests/:id/quotations/:quotationId/payment: start or resume paying it. */
  static async payQuotation(req: Request, res: Response) {
    const body = validate(payQuotationSchema, req.body ?? {});
    res.status(200).json(await QuotationPaymentSvc.start(req.user.userId, req.params.id, req.params.quotationId, body));
  }

  /** GET /client/lawyer-requests/:id/payment: where the client's payment stands. */
  static async payment(req: Request, res: Response) {
    res.status(200).json(await QuotationPaymentSvc.status(req.user.userId, req.params.id));
  }

  static async withdraw(req: Request, res: Response) {
    res.status(200).json(await ClientRequestSvc.withdraw(req.user.userId, req.params.id));
  }

  static async end(req: Request, res: Response) {
    const body = validate(endClientRequestSchema, req.body ?? {});
    res.status(200).json(await ClientRequestSvc.end(req.user.userId, req.params.id, body));
  }

  /** POST /client/lawyer-requests/:id/completion/confirm: the work is finished; the engagement closes. */
  static async confirmCompletion(req: Request, res: Response) {
    res.status(200).json(await ClientRequestSvc.confirmCompletion(req.user.userId, req.params.id));
  }

  /** POST /client/lawyer-requests/:id/completion/decline: it isn't finished yet, and why. */
  static async declineCompletion(req: Request, res: Response) {
    const body = validate(declineCompletionSchema, req.body ?? {});
    res.status(200).json(await ClientRequestSvc.declineCompletion(req.user.userId, req.params.id, body));
  }

  /** The thread with one lawyer (#517; `?claimId=`, or the hired lawyer's), oldest first, with how
   * many of the lawyer's messages are unread. */
  static async messages(req: Request, res: Response) {
    const { claimId, ...query } = validate(listEngagementMessagesSchema, req.query);
    const thread = await EngagementMessageSvc.forClient(req.user.userId, req.params.id, claimId);
    res.set("Cache-Control", "private, no-store").status(200).json(await EngagementMessageSvc.list(thread, "CLIENT", query, evidenceActor(req)));
  }

  static async postMessage(req: Request, res: Response) {
    const { claimId } = validate(engagementThreadSchema, req.query);
    const body = validate(postEngagementMessageSchema, req.body ?? {});
    const thread = await EngagementMessageSvc.forClient(req.user.userId, req.params.id, claimId);
    const key = req.get("Idempotency-Key");
    const message = body.expectedRevisionId !== undefined || key !== undefined
      ? await EngagementMessageSvc.postEvidence(thread, evidenceActor(req), body, key)
      : await EngagementMessageSvc.post(thread, "CLIENT", req.user.userId, body);
    res.set("Cache-Control", "private, no-store").status(201).json(message);
  }

  static async eligibleEvidence(req: Request, res: Response) {
    const { cursor, limit } = validate(engagementEvidencePageSchema, req.query);
    res.set("Cache-Control", "private, no-store").json(await EngagementEvidenceSvc.picker(evidenceActor(req), req.params.id, limit, cursor));
  }

  static async evidence(req: Request, res: Response) {
    const { cursor, limit } = validate(engagementEvidencePageSchema, req.query);
    res.set("Cache-Control", "private, no-store").json(await EngagementEvidenceSvc.list(evidenceActor(req), req.params.id, limit, cursor));
  }

  static async evidenceFile(req: Request, res: Response) {
    await EngagementEvidenceSvc.stream(evidenceActor(req), req, res);
  }

  static async withdrawEvidence(req: Request, res: Response) {
    const { expectedGrantId } = validate(withdrawEvidenceSchema, req.body);
    await EngagementEvidenceSvc.withdraw(evidenceActor(req), req.params.id, req.params.shareId, expectedGrantId);
    res.set("Cache-Control", "private, no-store").status(204).end();
  }

  static async readMessages(req: Request, res: Response) {
    const { claimId } = validate(engagementThreadSchema, req.query);
    await EngagementMessageSvc.markRead(await EngagementMessageSvc.forClient(req.user.userId, req.params.id, claimId), "CLIENT");
    res.status(204).end();
  }

  static async feedback(req: Request, res: Response) {
    const body = validate(feedbackClientRequestSchema, req.body ?? {});
    res.status(201).json(await ClientRequestSvc.feedback(req.user.userId, req.params.id, body));
  }
}

import { Request, Response } from "express";
import type { ObjectSchema } from "joi";
import ClientRequestLawyerSvc, { type LawyerContext } from "../services/client-request-lawyer.service";
import EngagementMessageSvc from "../services/engagement-message.service";
import DocumentCommentSvc from "../services/document-comment.service";
import EngagementEvidenceSvc from "../services/engagement-evidence.service";
import { engagementEvidencePageSchema, lawyerMatterBindingSchema } from "../validation/client-request.validation";
import { workspaceOf } from "../utils/workspace";
import HttpError from "../utils/http-error";
import { getTenantContext } from "../utils/tenant-context";
import { aiTopUpSchema, approveClientRequestSchema, documentCommentSchema, closeClientRequestSchema, listEngagementMessagesSchema, postEngagementMessageSchema, legacyQuoteClientRequestSchema, listLawyerClientRequestsSchema, passClientRequestSchema, quoteClientRequestSchema, releaseClientRequestSchema } from "../validation/client-request.validation";

function validate<T>(schema: ObjectSchema<T>, input: unknown, code?: string): T {
  const { error, value } = schema.validate(input, { stripUnknown: true, convert: true });
  if (error) throw new HttpError(error.message, 400, code);
  return value;
}

function lawyerOf(req: Request): LawyerContext {
  const { userId, organizationId, tenantCode } = getTenantContext(req);
  return { userId, organizationId, tenantCode };
}

function lawyerThread(req: Request) {
  const { caseId, claimId } = validate(lawyerMatterBindingSchema, req.query);
  return caseId
    ? EngagementMessageSvc.forMatter(workspaceOf(req), caseId, { requestId: req.params.id, claimId })
    : EngagementMessageSvc.forLawyer(lawyerOf(req).userId, req.params.id);
}

/** The lawyer app's client requests (/api/client-requests): the inbox, claim and pass (#511), and
 * the conflict check, release and quote (#512).
 * resolveOrganization has checked the lawyer belongs to the X-Organization-Id organization. */
export default class ClientRequestLawyerCtrl {
  static async clientConversation(req: Request, res: Response) {
    res.set("Cache-Control", "private, no-store");
    res.json(await EngagementMessageSvc.clientConversation(workspaceOf(req), req.params.caseId));
  }

  static async list(req: Request, res: Response) {
    const query = validate(listLawyerClientRequestsSchema, req.query);
    res.status(200).json(await ClientRequestLawyerSvc.list(lawyerOf(req), query));
  }

  static async get(req: Request, res: Response) {
    res.status(200).json(await ClientRequestLawyerSvc.get(lawyerOf(req), req.params.id));
  }

  static async claim(req: Request, res: Response) {
    res.status(200).json(await ClientRequestLawyerSvc.claim(lawyerOf(req), req.params.id));
  }

  /** POST /client-requests/:id/approve: the lawyer the client chose approves the case. */
  static async approve(req: Request, res: Response) {
    const body = validate(approveClientRequestSchema, req.body ?? {}, "CONFLICT_CHECK_REQUIRED");
    res.status(200).json(await ClientRequestLawyerSvc.approve(lawyerOf(req), req.params.id, body.noConflict, body.expectedGenerationId));
  }

  static async parties(req: Request, res: Response) {
    res.status(200).json(await ClientRequestLawyerSvc.parties(lawyerOf(req), req.params.id));
  }

  static async intakePackage(req: Request, res: Response) {
    res.status(200).json(await ClientRequestLawyerSvc.intakePackage(lawyerOf(req), req.params.id));
  }

  /** B6: the lawyer's comments on the client's documents, with the client's replies. */
  static async documentComments(req: Request, res: Response) {
    res.status(200).json(await DocumentCommentSvc.listForLawyer(lawyerOf(req), req.params.id));
  }

  static async addDocumentComment(req: Request, res: Response) {
    const { body } = validate(documentCommentSchema, req.body ?? {});
    res.status(201).json(await DocumentCommentSvc.addForLawyer(lawyerOf(req), req.params.id, req.params.documentId, body));
  }

  static async release(req: Request, res: Response) {
    const body = validate(releaseClientRequestSchema, req.body ?? {});
    res.status(200).json(await ClientRequestLawyerSvc.release(lawyerOf(req), req.params.id, body));
  }

  static async quote(req: Request, res: Response) {
    const body = validate(legacyQuoteClientRequestSchema, req.body ?? {});
    res.status(200).json(await ClientRequestLawyerSvc.quote(lawyerOf(req), req.params.id, body));
  }

  /** PUT /client-requests/:id/quotation: save the draft. */
  static async saveQuotation(req: Request, res: Response) {
    const body = validate(quoteClientRequestSchema, req.body ?? {});
    res.status(200).json(await ClientRequestLawyerSvc.saveQuotation(lawyerOf(req), req.params.id, body));
  }

  /** POST /client-requests/:id/quotation/send */
  static async sendQuotation(req: Request, res: Response) {
    res.status(200).json(await ClientRequestLawyerSvc.sendQuotation(lawyerOf(req), req.params.id));
  }

  /** POST /client-requests/:id/quotation/withdraw */
  static async withdrawQuotation(req: Request, res: Response) {
    res.status(200).json(await ClientRequestLawyerSvc.withdrawQuotation(lawyerOf(req), req.params.id));
  }

  static async retryCharge(req: Request, res: Response) {
    res.status(200).json(await ClientRequestLawyerSvc.retryCharge(lawyerOf(req), req.params.id));
  }

  /** Retired: always 410 COPY_RETIRED (ClientRequestLawyerSvc.copy). Kept mounted so a lawyer app
   * still showing the old button gets a clear answer rather than a 404. */
  static async copy(req: Request, _res: Response) {
    await ClientRequestLawyerSvc.copy(lawyerOf(req), req.params.id);
  }

  static async invoice(req: Request, res: Response) {
    res.status(200).json(await ClientRequestLawyerSvc.invoice(lawyerOf(req), req.params.id));
  }

  static async aiBudget(req: Request, res: Response) {
    res.status(200).json(await ClientRequestLawyerSvc.aiBudget(lawyerOf(req), req.params.id));
  }

  static async topUp(req: Request, res: Response) {
    const body = validate(aiTopUpSchema, req.body ?? {});
    res.status(202).json(await ClientRequestLawyerSvc.topUp(lawyerOf(req), req.params.id, body));
  }

  /** Their thread with the client (#517; from joining since phase 5b), oldest first, with how many of
   * the client's messages are unread. */
  static async messages(req: Request, res: Response) {
    const query = validate(listEngagementMessagesSchema, req.query);
    const thread = await lawyerThread(req);
    res.set("Cache-Control", "private, no-store").status(200).json(await EngagementMessageSvc.list(thread, "LAWYER", query, { ...lawyerOf(req), side: "LAWYER" }));
  }

  static async postMessage(req: Request, res: Response) {
    const body = validate(postEngagementMessageSchema, req.body ?? {});
    const thread = await lawyerThread(req);
    res.status(201).json(await EngagementMessageSvc.post(thread, "LAWYER", lawyerOf(req).userId, { body: body.body }));
  }

  static async readMessages(req: Request, res: Response) {
    await EngagementMessageSvc.markRead(await lawyerThread(req), "LAWYER");
    res.status(204).end();
  }

  static async evidence(req: Request, res: Response) {
    const { cursor, limit } = validate(engagementEvidencePageSchema, req.query);
    res.set("Cache-Control", "private, no-store").json(await EngagementEvidenceSvc.list({ ...lawyerOf(req), side: "LAWYER" }, req.params.id, limit, cursor));
  }

  static async evidenceFile(req: Request, res: Response) {
    await EngagementEvidenceSvc.stream({ ...lawyerOf(req), side: "LAWYER" }, req, res);
  }

  static async close(req: Request, res: Response) {
    const body = validate(closeClientRequestSchema, req.body ?? {});
    res.status(200).json(await ClientRequestLawyerSvc.close(lawyerOf(req), req.params.id, body));
  }

  static async pass(req: Request, res: Response) {
    const body = validate(passClientRequestSchema, req.body ?? {});
    await ClientRequestLawyerSvc.pass(lawyerOf(req), req.params.id, body);
    res.status(204).end();
  }
}

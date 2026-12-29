import prisma from "../lib/prisma";
import { emitToUser } from "../lib/socket";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";
import { openField, sealField } from "../utils/field-crypto";
import ClientCaseSvc, { type ClientWorkspace } from "./client-case.service";
import ClientRequestLawyerSvc, { type LawyerContext } from "./client-request-lawyer.service";

/**
 * B6: a lawyer's comments on the client's documents, and the client's replies. The engaged lawyer
 * comments from the intake package's Documents tab; the client sees every comment on their case's
 * documents in the app's Feed and answers one. One thread per lawyer and document. Comments are
 * kept as long as the document is; once the engagement ends, nobody can add to them.
 */

const BODY = "DocumentComment.body";
export const DOCUMENT_COMMENT_MAX_LENGTH = 2000;
/** Socket event to the other side when a comment or reply is added (payload: DocumentCommentEvent). */
export const DOCUMENT_COMMENT_EVENT = "document:comment";

export interface DocumentCommentDto {
  id: string;
  documentId: string;
  side: "LAWYER" | "CLIENT";
  /** The lawyer's name on their comments; "You" is for the app to say on the client's own. */
  author: string;
  body: string;
  /** The lawyer comment a client reply answers; null on a lawyer's comment. */
  replyTo: string | null;
  createdAt: string;
  /** On a lawyer's comment: the client can still answer it, because that lawyer is still engaged on
   * the case. Always false on a reply. */
  canReply: boolean;
}

export interface DocumentCommentEvent {
  caseId: string;
  requestId: string;
  comment: DocumentCommentDto;
}

type Row = {
  id: string; documentId: string; side: string; parentId: string | null; body: string; createdAt: Date;
  claim: { outcome: string | null; lawyer: { name: string | null; username: string }; request: { status: string } };
};

const SELECT = { id: true, documentId: true, side: true, parentId: true, body: true, createdAt: true,
  claim: { select: { outcome: true, lawyer: { select: { name: true, username: true } }, request: { select: { status: true } } } } } as const;

/** The comment as both apps read it, or null when its body is sealed and can't be opened (that one
 * is left out, as a thread's message is). */
function toDto(row: Row): DocumentCommentDto | null {
  const body = openField(row.body, BODY);
  if (body === null) {
    logger.warn("Document comment left out: its body is sealed and cannot be opened", { commentId: row.id });
    return null;
  }
  return {
    id: row.id,
    documentId: row.documentId,
    side: row.side === "CLIENT" ? "CLIENT" : "LAWYER",
    author: row.side === "CLIENT" ? "" : row.claim.lawyer.name || row.claim.lawyer.username,
    body,
    replyTo: row.parentId,
    createdAt: row.createdAt.toISOString(),
    canReply: row.side !== "CLIENT" && row.claim.outcome === "ENGAGED" && row.claim.request.status === "ENGAGED",
  };
}

const dtos = (rows: Row[]) => rows.map(toDto).filter((c): c is DocumentCommentDto => !!c);

function cleanBody(body: string): string {
  const text = body.trim();
  if (!text || text.length > DOCUMENT_COMMENT_MAX_LENGTH) throw new HttpError("Check the comment and try again.", 400);
  return text;
}

/** KR's approved hand-off shows the lawyer frozen copies under its own consent, not the client's
 * documents: commenting there is not built yet. */
function assertCommentsOffered(lawyer: LawyerContext) {
  if (lawyer.tenantCode === "KR") throw new HttpError("Comments on documents aren't available here yet", 409, "DOCUMENT_COMMENTS_UNAVAILABLE");
}

export default class DocumentCommentSvc {
  /** The engaged lawyer's own comments and the client's replies to them, on this request's case. */
  static async listForLawyer(lawyer: LawyerContext, requestId: string): Promise<DocumentCommentDto[]> {
    assertCommentsOffered(lawyer);
    const request = await ClientRequestLawyerSvc.engagedRequest(lawyer, requestId, "This request isn't engaged.");
    const claim = request.claims.find((c) => c.lawyerId === lawyer.userId && c.outcome === "ENGAGED")!;
    return dtos(await prisma.documentComment.findMany({ where: { claimId: claim.id, caseId: request.caseId, document: { status: "ACTIVE" } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: SELECT }));
  }

  /** A lawyer's comment on one of the client's documents (an id from the intake package). */
  static async addForLawyer(lawyer: LawyerContext, requestId: string, documentId: string, body: string): Promise<DocumentCommentDto> {
    assertCommentsOffered(lawyer);
    const text = cleanBody(body);
    const request = await ClientRequestLawyerSvc.engagedRequest(lawyer, requestId, "This request isn't engaged.");
    const claim = request.claims.find((c) => c.lawyerId === lawyer.userId && c.outcome === "ENGAGED")!;
    const document = await prisma.document.findFirst({ where: { id: documentId, caseId: request.caseId, status: "ACTIVE" }, select: { id: true } });
    if (!document) throw new HttpError("Document not found", 404);
    const row = await prisma.documentComment.create({
      data: { documentId, caseId: request.caseId, claimId: claim.id, authorId: lawyer.userId, side: "LAWYER", body: sealField(text, BODY, true) },
      select: SELECT,
    });
    const comment = toDto(row)!;
    emitToUser(request.clientId, DOCUMENT_COMMENT_EVENT, { caseId: request.caseId, requestId, comment } satisfies DocumentCommentEvent);
    return comment;
  }

  /** Every lawyer's comments on the client's case documents, and the client's replies, oldest first. */
  static async listForClient(workspace: ClientWorkspace, caseId: string): Promise<DocumentCommentDto[]> {
    await ClientCaseSvc.load(workspace, caseId);
    return dtos(await prisma.documentComment.findMany({
      where: { caseId, document: { status: "ACTIVE" } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: SELECT,
    }));
  }

  /** The client's answer to a lawyer's comment on one of their documents, while that lawyer is still
   * engaged on the case (409 DOCUMENT_COMMENTS_CLOSED after). */
  static async replyForClient(workspace: ClientWorkspace, userId: string, caseId: string, documentId: string, replyTo: string, body: string): Promise<DocumentCommentDto> {
    const text = cleanBody(body);
    await ClientCaseSvc.load(workspace, caseId);
    const parent = await prisma.documentComment.findFirst({
      where: { id: replyTo, caseId, documentId, side: "LAWYER", document: { status: "ACTIVE" } },
      select: { id: true, claimId: true, claim: { select: { outcome: true, lawyerId: true, request: { select: { id: true, status: true, clientId: true } } } } },
    });
    if (!parent || parent.claim.request.clientId !== userId) throw new HttpError("Comment not found", 404);
    if (parent.claim.outcome !== "ENGAGED" || parent.claim.request.status !== "ENGAGED") {
      throw new HttpError("This lawyer is no longer on your case", 409, "DOCUMENT_COMMENTS_CLOSED");
    }
    const row = await prisma.documentComment.create({
      data: { documentId, caseId, claimId: parent.claimId, authorId: userId, side: "CLIENT", parentId: parent.id, body: sealField(text, BODY, true) },
      select: SELECT,
    });
    const comment = toDto(row)!;
    emitToUser(parent.claim.lawyerId, DOCUMENT_COMMENT_EVENT, { caseId, requestId: parent.claim.request.id, comment } satisfies DocumentCommentEvent);
    return comment;
  }
}

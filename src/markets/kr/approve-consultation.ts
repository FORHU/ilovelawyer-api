import { Prisma } from "@prisma/client";
import prisma from "../../lib/prisma";
import ClientRequestRepo from "../../repositories/client-request.repository";
import HttpError from "../../utils/http-error";
import { caseScope, scopeWhere } from "../../utils/workspace";
import { saveApprovalAlert } from "./approval-alert";
import { KR_CONSULTATION_VERSION, KR_SHARING_VERSION } from "./consultation";

type Approval = {
  requestId: string;
  caseId: string;
  lawyerId: string;
  clientId: string;
  organizationId: string | null;
  claimId: string;
};

/** Independent case and document rows reference the same stored files. FilesRepo keeps a file
 * while any document references it. Approval never creates or removes objects in storage. */
export default async function approveKrConsultation(a: Approval) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw(
      Prisma.sql`SELECT id FROM "Case" WHERE id = ${a.caseId} FOR UPDATE`,
    );
    const ownClaim = await tx.clientRequestClaim.findFirst({
      where: { id: a.claimId, requestId: a.requestId, lawyerId: a.lawyerId },
      select: { outcome: true, lawyerCaseId: true, lawyer: { select: { name: true, username: true } } },
    });
    if (ownClaim?.outcome === "ENGAGED" && ownClaim.lawyerCaseId)
      return null;
    if (!ownClaim) throw new HttpError("상담 요청 상태를 다시 확인하세요.", 409, "INVALID_REQUEST_STATUS");
    const grants = await tx.krRequestConsent.count({ where: { requestId: a.requestId, lawyerId: a.lawyerId,
      purpose: { in: ["APPROVAL_CASE", "APPROVAL_SENSITIVE"] }, version: KR_SHARING_VERSION } });
    if (grants !== 2) throw new HttpError("사건 자료 제공에 관한 동의가 필요합니다.", 403, "CONSENT_REQUIRED");
    const conflict = await ClientRequestRepo.findEngagedLawyerForCase(
      a.caseId,
      tx,
      a.requestId,
    );
    if (conflict)
      throw new HttpError(
        "이미 다른 변호사가 승인한 사건입니다.",
        409,
        "CASE_ALREADY_ENGAGED",
      );
    const now = new Date();
    const engaged = await tx.clientRequest.updateMany({
      where: {
        id: a.requestId,
        caseId: a.caseId,
        consentVersion: KR_CONSULTATION_VERSION,
        status: "ROUTED",
        requestedOnly: true,
        requestedLawyerId: a.lawyerId,
      },
      data: { status: "ENGAGED", engagedAt: now, pickByAt: null },
    });
    if (!engaged.count)
      throw new HttpError(
        "상담 요청 상태를 다시 확인하세요.",
        409,
        "INVALID_REQUEST_STATUS",
      );
    const source = await tx.case.findUniqueOrThrow({ where: { id: a.caseId } });
    const owned = await tx.case.create({
      data: {
        userId: a.lawyerId,
        organizationId: a.organizationId,
        copiedFromCaseId: a.caseId,
        copiedAt: now,
        caseName: source.caseName,
        jurisdiction: source.jurisdiction,
        ukJurisdiction: source.ukJurisdiction,
        outsideUk: source.outsideUk,
        caseAreas: source.caseAreas,
        notes: source.notes,
      },
    });
    // FOR SHARE keeps a simultaneous removal from retiring the file before the new ownership row commits.
    await tx.$queryRaw(
      Prisma.sql`SELECT id FROM "Document" WHERE "caseId" = ${a.caseId} AND status = 'ACTIVE' FOR SHARE`,
    );
    const docs = await tx.document.findMany({
      where: {
        caseId: a.caseId,
        ...scopeWhere(caseScope(source)),
        status: "ACTIVE",
      },
      select: {
        id: true,
        fileId: true,
        name: true,
        documentType: true,
        fileSize: true,
        mimeType: true,
        category: true,
        file: { select: { s3Key: true, fileStatus: true } },
      },
    });
    if (
      docs.some(
        (doc) => !doc.file?.s3Key || doc.file.fileStatus === "FOR_DELETION",
      )
    ) {
      throw new HttpError(
        "첨부 서류를 공유할 수 없습니다. 자료를 확인한 뒤 다시 시도하세요.",
        409,
        "CASE_DOCUMENT_UNAVAILABLE",
      );
    }
    if (docs.length)
      await tx.document.createMany({
        data: docs.map((doc) => ({
          userId: a.lawyerId,
          organizationId: a.organizationId,
          caseId: owned.id,
          copiedFromId: doc.id,
          fileId: doc.fileId,
          name: doc.name,
          documentType: doc.documentType,
          fileSize: doc.fileSize,
          mimeType: doc.mimeType,
          category: doc.category,
        })),
      });
    const claim = await tx.clientRequestClaim.updateMany({
      where: {
        id: a.claimId,
        requestId: a.requestId,
        lawyerId: a.lawyerId,
        outcome: null,
        expiresAt: { gt: now },
      },
      data: { outcome: "ENGAGED", openRequestId: null, lawyerCaseId: owned.id },
    });
    if (!claim.count)
      throw new HttpError(
        "상담 요청 상태를 다시 확인하세요.",
        409,
        "INVALID_REQUEST_STATUS",
      );
    await tx.auditEvent.create({
      data: {
        caseId: a.caseId,
        actorId: a.lawyerId,
        action: "client_request.approved",
        payload: {
          requestId: a.requestId,
          claimId: a.claimId,
          noConflictConfirmed: true,
          lawyerCaseId: owned.id,
        },
      },
    });
    return saveApprovalAlert(tx, a.clientId, a.caseId, ownClaim.lawyer.name?.trim() || ownClaim.lawyer.username);
  });
}

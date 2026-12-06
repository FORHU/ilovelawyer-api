import { Prisma } from "@prisma/client";
import prisma from "../../lib/prisma";
import ClientRequestRepo from "../../repositories/client-request.repository";
import { readDisclosure } from "../../services/consultation-disclosure.service";
import logger from "../../utils/logger";
import HttpError from "../../utils/http-error";
import { captureApprovedHandoff } from "./approved-handoff-capture";
import { deliverApprovedHandoff } from "./approved-handoff";
import { saveApprovalAlert } from "./approval-alert";
import { KR_CONSULTATION_VERSIONS, krSharingVersion } from "./consultation";

type Approval = {
  requestId: string;
  caseId: string;
  lawyerId: string;
  clientId: string;
  organizationId: string | null;
  claimId: string;
};

/** Commit the authorization and frozen source set together. A concurrent change can make
 * PostgreSQL reject a repeatable-read transaction; replay the complete decision then. */
export default async function approveKrConsultation(a: Approval) {
  const approved = await recordWithRetry(a);
  // Storage delivery follows the committed approval. A transient infrastructure error must
  // leave its frozen pending item recoverable and must not suppress the approval alert.
  await deliverApprovedHandoff(approved.caseId).catch(() => {
    logger.warn("Approved case has pending file deliveries", { caseId: approved.caseId });
  });
  return approved.notification;
}

async function recordWithRetry(a: Approval) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await recordApproval(a);
    } catch (error) {
      if (attempt >= 3 || !(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2034") throw error;
    }
  }
}

function recordApproval(a: Approval) {
  return prisma.$transaction(async (tx) => {
    const [boundary] = await tx.$queryRaw<{at: Date}[]>(
      Prisma.sql`SELECT statement_timestamp() AS at FROM "Case" WHERE id = ${a.caseId} FOR UPDATE`,
    );
    const ownClaim = await tx.clientRequestClaim.findFirst({
      where: { id: a.claimId, requestId: a.requestId, lawyerId: a.lawyerId },
      select: { outcome: true, lawyerCaseId: true, lawyer: { select: { name: true, username: true } } },
    });
    if (ownClaim?.outcome === "ENGAGED" && ownClaim.lawyerCaseId)
      return { caseId: ownClaim.lawyerCaseId, notification: null };
    if (!ownClaim) throw new HttpError("상담 요청 상태를 다시 확인하세요.", 409, "INVALID_REQUEST_STATUS");
    const receipt = await tx.clientRequest.findUniqueOrThrow({where:{id:a.requestId},select:{disclosure:true}});
    const grants = await tx.krRequestConsent.count({ where: { requestId: a.requestId, lawyerId: a.lawyerId,
      purpose: { in: ["APPROVAL_CASE", "APPROVAL_SENSITIVE"] }, version: krSharingVersion(!!receipt.disclosure) } });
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
    const now = boundary.at;
    const engaged = await tx.clientRequest.updateMany({
      where: {
        id: a.requestId,
        caseId: a.caseId,
        consentVersion: { in: KR_CONSULTATION_VERSIONS },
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
    const disclosure = receipt.disclosure ? readDisclosure(receipt.disclosure) : null;
    const owned = await tx.case.create({
      data: {
        userId: a.lawyerId,
        organizationId: a.organizationId,
        copiedFromCaseId: a.caseId,
        copiedAt: now,
        caseName: disclosure ? "상담 요청" : source.caseName,
        jurisdiction: disclosure ? null : source.jurisdiction,
        ukJurisdiction: disclosure ? null : source.ukJurisdiction,
        outsideUk: disclosure ? false : source.outsideUk,
        caseAreas: disclosure ? [] : source.caseAreas,
        notes: disclosure ? disclosure.summary : source.notes,
      },
    });
    await captureApprovedHandoff(tx, source, owned.id, now, disclosure?.documentIds);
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
    const notification = await saveApprovalAlert(tx, a.clientId, a.caseId, ownClaim.lawyer.name?.trim() || ownClaim.lawyer.username);
    return { caseId: owned.id, notification };
  }, { isolationLevel: "RepeatableRead", timeout: 30_000 });
}

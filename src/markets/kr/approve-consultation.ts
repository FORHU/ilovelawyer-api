import { Prisma } from "@prisma/client";
import prisma from "../../lib/prisma";
import ClientRequestRepo from "../../repositories/client-request.repository";
import { readDisclosure } from "../../services/consultation-disclosure.service";
import logger from "../../utils/logger";
import HttpError from "../../utils/http-error";
import { captureApprovedHandoff } from "./approved-handoff-capture";
import { deliverApprovedHandoff } from "./approved-handoff";
import { saveApprovalAlert } from "./approval-alert";
import { loadGeneration, stale, verifyGeneration } from "./scoped-consent";
import { KR_SCOPED_CONSENT, KR_CONSULTATION_VERSIONS, krSharingVersion } from "./consultation";

type Approval = {
  requestId: string;
  caseId: string;
  lawyerId: string;
  clientId: string;
  organizationId: string | null;
  claimId: string;
  expectedGenerationId?:string;
};

/** Commit the authorization and frozen source set together. A concurrent change can make
 * PostgreSQL reject a repeatable-read transaction; replay the complete decision then. */
export default async function approveKrConsultation(a: Approval) {
  const approved = await recordWithRetry(a);
  if ("scopeStale" in approved) throw stale();
  // Storage delivery follows the committed approval. A transient infrastructure error must
  // leave its frozen pending item recoverable and must not suppress the approval alert.
  const delivery = deliverApprovedHandoff(approved.caseId).catch(() => {
    logger.warn("Approved case has pending file deliveries", { caseId: approved.caseId });
  });
  if (!approved.scoped) await delivery;
  return approved.notification;
}

async function recordWithRetry(a: Approval) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await recordApproval(a);
    } catch (error) {
      const retryable = error instanceof Prisma.PrismaClientKnownRequestError &&
        (error.code === "P2034" || (error.code === "P2010" && error.meta?.code === "40001"));
      if (!retryable || attempt >= 3) throw error;
    }
  }
}

function recordApproval(a: Approval) {
  return prisma.$transaction(async (tx) => {
    const [boundary] = await tx.$queryRaw<{at: Date}[]>(
      Prisma.sql`SELECT statement_timestamp() AS at FROM "Case" WHERE id = ${a.caseId} FOR UPDATE`,
    );
    // A second approver may have taken its repeatable-read snapshot before the first
    // committed. Lock the request too so PostgreSQL retries against its new generation/status.
    await tx.$queryRaw`SELECT id FROM "ClientRequest" WHERE id = ${a.requestId} FOR UPDATE`;
    const ownClaim = await tx.clientRequestClaim.findFirst({
      where: { id: a.claimId, requestId: a.requestId, lawyerId: a.lawyerId },
      select: { organizationId:true, outcome: true, lawyerCaseId: true, lawyer: { select: { name: true, username: true } } },
    });
    if (!ownClaim) throw new HttpError("상담 요청 상태를 다시 확인하세요.", 409, "INVALID_REQUEST_STATUS");
    const receipt = await tx.clientRequest.findUniqueOrThrow({where:{id:a.requestId}});
    const scoped = receipt.consentVersion === KR_SCOPED_CONSENT;
    if (scoped) {
      if (receipt.clientId !== a.clientId || receipt.requestedLawyerId !== a.lawyerId || ownClaim.organizationId !== a.organizationId) throw new HttpError("Unavailable",404);
      if (!a.expectedGenerationId || receipt.currentGenerationId !== a.expectedGenerationId) throw stale();
    }
    if (ownClaim.outcome === "ENGAGED" && ownClaim.lawyerCaseId)
      return { caseId: ownClaim.lawyerCaseId, notification: null, scoped };
    let accepted;
    if (scoped) {
      accepted = await loadGeneration(tx,receipt);
      try { await verifyGeneration(tx,receipt,accepted.generation,accepted.snapshot); }
      catch (error) {
        if (!(error instanceof HttpError) || (error.code !== "CONSULTATION_SCOPE_STALE" && error.statusCode !== 404)) throw error;
        await tx.krConsentGeneration.updateMany({where:{id:accepted.generation.id,staleAt:null},data:{staleAt:new Date()}});
        return {scopeStale:true} as const;
      }
    } else {
    const grants = await tx.krRequestConsent.count({ where: { requestId: a.requestId, lawyerId: a.lawyerId,
      purpose: { in: ["APPROVAL_CASE", "APPROVAL_SENSITIVE"] }, version: krSharingVersion(!!receipt.disclosure) } });
    if (grants !== 2) throw new HttpError("사건 자료 제공에 관한 동의가 필요합니다.", 403, "CONSENT_REQUIRED");
    }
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
    const stored = accepted?.snapshot.disclosure ?? receipt.disclosure;
    const disclosure = stored ? readDisclosure(stored) : null;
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
    await captureApprovedHandoff(tx, source, owned.id, now, disclosure?.documentIds, accepted?.snapshot.pins, disclosure?.unreadableDocumentIds);
    const claim = await tx.clientRequestClaim.updateMany({
      where: {
        id: a.claimId,
        requestId: a.requestId,
        lawyerId: a.lawyerId,
        outcome: null,
        expiresAt: { gt: accepted ? new Date() : now },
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
          ...(accepted && {generationId:accepted.generation.id}),
          lawyerCaseId: owned.id,
        },
      },
    });
    const notification = await saveApprovalAlert(tx, a.clientId, a.caseId, ownClaim.lawyer.name?.trim() || ownClaim.lawyer.username);
    return { caseId: owned.id, notification, scoped: !!accepted };
  }, { isolationLevel: "RepeatableRead", timeout: 30_000 });
}

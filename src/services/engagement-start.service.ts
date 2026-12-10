import { Prisma, type Quotation } from "@prisma/client";
import ClientRequestRepo from "../repositories/client-request.repository";
import OrganizationRepo from "../repositories/organization.repository";
import AuthRepo from "../repositories/auth.repository";
import { readDisclosure } from "./consultation-disclosure.service";
import { captureApprovedHandoff } from "../markets/kr/approved-handoff-capture";
import { deliverApprovedHandoff } from "../markets/kr/approved-handoff";
import CaseSeedSvc from "./case-seed.service";
import NotificationSvc from "./notification.service";
import WalletSvc from "./wallet.service";
import { emitToUser } from "../lib/socket";
import prisma from "../lib/prisma";
import logger from "../utils/logger";
import { moneyText } from "../utils/money-text";
import type { ClientRequestUpdatedEvent } from "../types/client-handoff";

async function notify(userId: string, n: { title: string; message: string; link: string }) {
  await NotificationSvc.create({ userId, type: "CLIENT_REQUEST", ...n }).catch((err) => logger.error("Quotation payment: failed to create notification", { err, userId }));
}

/**
 * What happens once a request is ENGAGED, whichever way it got there: the lawyer is given their own
 * seeded Case, and both sides are told. Moved out of QuotationPaymentSvc unchanged, so an engagement
 * that doesn't come from a quotation payment can use it.
 */
export default class EngagementStartSvc {
  /** The request is ENGAGED: the lawyer gets their own seeded Case (client-invites-own-lawyer,
   * Task 10 — never shared `CaseAccess` into the client's case), both sides are told.
   * `paidDirectly`: the client pays the lawyer directly (KR), so the lawyer is told to arrange it. */
  static async afterEngaged(
    quotation: Pick<Quotation, "id" | "requestId" | "claimId">,
    claim: { organizationId: string | null; lawyerId: string },
    earnedMinor: number,
    walletId: string | null,
    currency = "GBP",
    opts: { paidDirectly?: boolean } = {},
  ) {
    const request = await ClientRequestRepo.findForLawyer(quotation.requestId);
    if (!request) return;
    const now = new Date().toISOString();
    await OrganizationRepo.writeAudit({ caseId: request.caseId, action: "client_request.engaged", payload: { requestId: request.id, quotationId: quotation.id } });
    const claimRow = request.claims.find((c) => c.id === quotation.claimId);
    if (claimRow) await EngagementStartSvc.seedLawyerCase(request.id, request.caseId, claimRow.id, claim.lawyerId, claim.organizationId, request.disclosure);
    const updated: ClientRequestUpdatedEvent = { requestId: request.id, status: "ENGAGED", updatedAt: now };
    emitToUser(request.clientId, "client-request:updated", updated);
    emitToUser(claim.lawyerId, "client-request:updated", updated);
    // A KR lawyer is told in Korean, in won.
    const kr = (await AuthRepo.findSiteCode(claim.lawyerId)) === "KR";
    await notify(claim.lawyerId, kr
      ? {
          title: "의뢰인 요청이 수임되었습니다",
          message:
            earnedMinor > 0
              ? `의뢰인이 견적 금액을 결제했습니다. ${moneyText(earnedMinor, currency)}이(가) 수익에 추가되었으며, 의뢰를 종료한 뒤 보류 기간이 지나면 출금할 수 있습니다.`
              : opts.paidDirectly
                ? "의뢰인이 견적을 수락했습니다. 보수는 의뢰인과 직접 협의해 받으며, ilovelawyer는 결제를 대신 받거나 수수료를 받지 않습니다."
                : "의뢰인이 견적을 수락했습니다.",
          link: `/homepage/client-requests/${request.id}`,
        }
      : {
          title: "You're engaged on a client request",
          message:
            earnedMinor > 0
              ? `The client paid your quote. ${moneyText(earnedMinor, currency)} is in your earnings, held until you close the engagement and for the usual hold after that.`
              : opts.paidDirectly
                ? "The client accepted your quote. Arrange your fee with them directly: ilovelawyer doesn't take a payment or a fee."
                : "The client accepted your quote.",
          link: `/homepage/client-requests/${request.id}`,
        });
    if (walletId) await WalletSvc.changedById(walletId);
  }

  /**
   * The request is ENGAGED because the lawyer the client chose approved the case
   * (ClientRequestLawyerSvc.approve): no quotation, payment or earning. The lawyer gets their own
   * seeded Case, as after a paid quotation, and both apps are told live. The client's bell and email
   * are ClientRequestNotifySvc.tellClientApproved; the lawyer did this themselves, so they get no bell.
   */
  static async afterApproved(requestId: string, claim: { id: string; organizationId: string | null; lawyerId: string }) {
    const request = await ClientRequestRepo.findForLawyer(requestId);
    if (!request) return;
    await OrganizationRepo.writeAudit({ caseId: request.caseId, actorId: claim.lawyerId, action: "client_request.engaged", payload: { requestId: request.id, claimId: claim.id } });
    await EngagementStartSvc.seedLawyerCase(request.id, request.caseId, claim.id, claim.lawyerId, claim.organizationId, request.disclosure);
    const updated: ClientRequestUpdatedEvent = { requestId: request.id, status: "ENGAGED", updatedAt: new Date().toISOString() };
    emitToUser(request.clientId, "client-request:updated", updated);
    emitToUser(claim.lawyerId, "client-request:updated", updated);
  }

  static async captureSelectedCase(tx: Prisma.TransactionClient, requestId: string, caseId: string, claimId: string, lawyerId: string, organizationId: string | null, storedDisclosure: string): Promise<string> {
    const disclosure = readDisclosure(storedDisclosure);
    if (disclosure.lawyerId !== lawyerId) throw new Error("Consultation recipient mismatch");
    await tx.$queryRaw(Prisma.sql`SELECT id FROM "Case" WHERE id = ${caseId} FOR UPDATE`);
    const claim = await tx.clientRequestClaim.findFirstOrThrow({where:{id:claimId, requestId,lawyerId,outcome:"ENGAGED"}});
    if (claim.lawyerCaseId) return claim.lawyerCaseId;
    if (await ClientRequestRepo.findEngagedLawyerForCase(caseId,tx,requestId)) throw new Error("Case already engaged");
    const source = await tx.case.findUniqueOrThrow({where:{id:caseId}});
    const now = new Date();
    const owned = await tx.case.create({data:{caseName:"Consultation request",notes:[disclosure.summary, disclosure.clientNote ? `Personal note from the client\n${disclosure.clientNote}` : null].filter(Boolean).join("\n\n"),userId:lawyerId,organizationId,copiedFromCaseId:source.id,copiedAt:now,caseAreas:[]}});
    await captureApprovedHandoff(tx,source,owned.id,now,disclosure.documentIds,undefined,disclosure.unreadableDocumentIds);
    await tx.clientRequestClaim.update({where:{id:claimId},data:{lawyerCaseId:owned.id}});
    return owned.id;
  }

  /**
   * Seeds the lawyer their own Case from the client's (CaseSeedSvc.seed, Task 10 — the marketplace
   * path's equivalent of `CaseLawyerInviteSvc.redeem`'s seed-then-lock pattern), and records it on
   * the claim. `QuotationPaymentRepo.settle` already committed this *request* ENGAGED in its own
   * transaction before `afterEngaged` is ever called — that can't be undone from here, the payment
   * is already taken. So the Case-row lock below isn't guarding this request's own transition (it's already
   * happened); it's here so this and a same-case invite redemption (`CaseLawyerInviteSvc.redeem`,
   * which takes the identical lock) are serialized against each other, and only one of them ends up
   * with a seeded Case. The recheck excludes this request at the DB level (`excludeRequestId`), so
   * finding anything means a *different* request is already ENGAGED on the case: seeding is skipped
   * (the now-pointless seeded Case is discarded, CaseSeedSvc.discard), it's logged at error level,
   * and the claim's `lawyerCaseId` stays null.
   *
   * KNOWN LIMITATION: on the marketplace-payment path specifically, QuotationPaymentRepo.settle
   * commits this request ENGAGED (driven by Stripe's payment_intent.succeeded webhook) strictly
   * before this lock ever runs — so two ENGAGED requests on one case, each with its own payment
   * already captured, CAN happen here. Nothing refunds automatically. Not fixed because ilovelawyer
   * is moving away from handling marketplace lawyer-payment transactions (future revenue: lawyer
   * subscription fee + client top-up credits). Tracked in the follow-up ticket (not yet filed)
   * alongside the ilovelawyer-app engagement-view gap. CaseLawyerInviteSvc's own checks now refuse
   * an invite (and its redemption) while any marketplace request is open on the case, so reaching
   * this needs a genuine concurrent race, not ordinary sequential use.
   *
   * A failed `seed()` itself (an S3 outage, say) is caught rather than left to propagate: this runs
   * in the middle of `afterEngaged`'s post-payment steps, and a thrown error here must not stop
   * the notifications/socket emits that come after it — same "skip, don't block" outcome as a
   * lock-loss.
   */
  static async seedLawyerCase(requestId: string, caseId: string, claimId: string, lawyerId: string, organizationId: string | null, storedDisclosure?: string | null): Promise<void> {
    if (storedDisclosure) {
      const destination = await prisma.$transaction(tx => EngagementStartSvc.captureSelectedCase(tx,requestId,caseId,claimId,lawyerId,organizationId,storedDisclosure));
      await deliverApprovedHandoff(destination).catch(() => logger.warn("Consultation files pending delivery",{requestId}));
      return;
    }
    let seeded: { caseId: string };
    try {
      seeded = await CaseSeedSvc.seed({ sourceCaseId: caseId, lawyerId, organizationId });
    } catch (err) {
      logger.error("Quotation payment: seeding the lawyer's own case failed; the claim's lawyerCaseId stays unset", { err, caseId, requestId });
      return;
    }
    const ok = await prisma.$transaction(async (tx) => {
      // Correctness depends on Postgres's default READ COMMITTED isolation (the recheck below sees
      // whatever a lock holder committed before releasing it); under REPEATABLE READ/SERIALIZABLE it
      // would read an older snapshot and could miss a same-case invite redemption's commit.
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "Case" WHERE id = ${caseId} FOR UPDATE`);
      // Excludes this request itself: findEngagedLawyerForCase is a plain findFirst, so without this
      // exclusion a genuine conflict (two ENGAGED requests on the case) could be missed whenever
      // Postgres happens to return this request's own row first.
      const engaged = await ClientRequestRepo.findEngagedLawyerForCase(caseId, tx, requestId);
      if (engaged) return false;
      await tx.clientRequestClaim.update({ where: { id: claimId }, data: { lawyerCaseId: seeded.caseId } });
      return true;
    });
    if (!ok) {
      logger.error("Quotation payment: case already has a different engaged lawyer; discarding the lawyer's seeded case", { caseId, requestId, seededCaseId: seeded.caseId });
      await CaseSeedSvc.discard(seeded.caseId);
    }
  }
}

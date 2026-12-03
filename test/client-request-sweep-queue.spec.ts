/** ClientRequestSweepQueue.tick — the client request timers: a claim's 24h hold lapsing (#511), and
 * a confirmed request whose introduction fee never went through going back after 48h (#933),
 * the 48h expiry, the 2h reminder and announcing (#510, ClientRequestNotifySvc, tested in
 * test/client-request-notify.spec.ts). No live Postgres: the claim repo is monkeypatched, same idiom as
 * test/account-deletion-queue.spec.ts. The lapse's own guard runs against the database in
 * test/client-request-claim-repository.spec.ts. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import KrApprovalEmail from "../src/markets/kr/approval-alert";
import { KR_CONSULTATION_VERSION } from "../src/markets/kr/consultation";
import ClientRequestSweepQueue from "../src/queues/client-request-sweep.queue";
import ClientRequestClaimRepo from "../src/repositories/client-request-claim.repository";
import ClientRequestRepo from "../src/repositories/client-request.repository";
import LawyerProfileRepo from "../src/repositories/lawyer-profile.repository";
import OrganizationRepo from "../src/repositories/organization.repository";
import NotificationSvc from "../src/services/notification.service";
import ClientRequestNotifySvc from "../src/services/client-request-notify.service";
import ClientRequestBriefSvc from "../src/services/client-request-brief.service";
import QuotationPaymentSvc from "../src/services/quotation-payment.service";
import WalletSvc from "../src/services/wallet.service";
import EngagementCompletionSvc from "../src/services/engagement-completion.service";
import SecurityAuditSvc from "../src/services/security-audit.service";
import * as socket from "../src/lib/socket";

/** Saves the named statics so afterEach can put them back. Spreading a class copies none of its
 * static methods, so `{ ...Repo }` would restore nothing. */
function stash<T extends object>(target: T, keys: (keyof T)[]) {
  const saved = keys.map((k) => [k, target[k]] as const);
  return () => saved.forEach(([k, v]) => ((target as any)[k] = v));
}

const NOW = new Date("2026-10-22T09:00:00.000Z");

const LAPSED = {
  id: "claim-1",
  requestId: "req-1",
  lawyerId: "lawyer-1",
  organizationId: "org-1",
  expiresAt: new Date(NOW.getTime() - 60_000),
  request: { caseId: "case-1", clientId: "client-1", consentVersion: "legacy" },
};

const UNPAID = {
  chargeId: "fee-1",
  requestId: "req-2",
  caseId: "case-2",
  clientId: "client-2",
  claim: { id: "claim-2", lawyerId: "lawyer-2", organizationId: null },
};

describe("ClientRequestSweepQueue.tick", () => {
  let restore: (() => void)[];
  // What the client would see after the lapse (ClientRequestRepo.shownStatus).
  let shown: string;
  let due: (typeof LAPSED)[];
  let unpaid: (typeof UNPAID)[];
  let unpaidWins: boolean;
  let unpaidReleased: string[];
  let lapseWins: boolean;
  let lapsed: { claimId: string; now: Date }[];
  let notifications: any[];
  let emitted: [string, string, any][];
  let securityAudits: any[];
  let audits: any[];
  let steps: string[];
  let lawyerSite: string;

  beforeEach(() => {
    restore = [
      stash(ClientRequestClaimRepo, ["findLapsed", "lapse", "findUnpaid", "lapseUnpaid"]),
      stash(KrApprovalEmail, ["retryDue"]),
      stash(ClientRequestRepo, ["shownStatus"]),
      stash(OrganizationRepo, ["writeAudit"]),
      stash(NotificationSvc, ["create"]),
      stash(SecurityAuditSvc, ["record"]),
      stash(socket, ["emitToUser"]),
      stash(ClientRequestNotifySvc, ["expireDue", "remindDue", "announceDue"]),
      stash(QuotationPaymentSvc, ["expireDue"]),
      stash(LawyerProfileRepo, ["findLawyerTenant"]),
      stash(WalletSvc, ["releaseDue", "resumeStalledPayouts"]),
      stash(EngagementCompletionSvc, ["closeDue"]),
      stash(ClientRequestBriefSvc, ["retryDue"]),
    ];
    steps = [];
    KrApprovalEmail.retryDue = async () => 0;
    // Tested against the database in test/quotation-payments.spec.ts.
    (QuotationPaymentSvc as any).expireDue = async () => (steps.push("quote-expiry"), 0);
    (EngagementCompletionSvc as any).closeDue = async () => (steps.push("complete"), 0);
    (WalletSvc as any).releaseDue = async () => (steps.push("release"), 0);
    (WalletSvc as any).resumeStalledPayouts = async () => (steps.push("resume-payouts"), 0);
    (ClientRequestNotifySvc as any).expireDue = async () => (steps.push("expire"), 0);
    (ClientRequestNotifySvc as any).remindDue = async () => (steps.push("remind"), 0);
    (ClientRequestNotifySvc as any).announceDue = async () => (steps.push("announce"), 0);
    // Tested in test/client-request-brief.spec.ts.
    (ClientRequestBriefSvc as any).retryDue = async () => (steps.push("brief-retry"), 0);
    // The lawyer's site decides the language of the lapse bell.
    lawyerSite = "UK";
    (LawyerProfileRepo as any).findLawyerTenant = async () => ({ role: "LAWYER", tenantCode: lawyerSite });
    due = [LAPSED];
    lapseWins = true;
    lapsed = [];
    unpaid = [];
    unpaidWins = true;
    unpaidReleased = [];
    (ClientRequestClaimRepo as any).findUnpaid = async () => unpaid;
    (ClientRequestClaimRepo as any).lapseUnpaid = async (u: typeof UNPAID) => (unpaidReleased.push(u.requestId), unpaidWins);
    notifications = [];
    emitted = [];
    securityAudits = [];
    audits = [];
    (ClientRequestClaimRepo as any).findLapsed = async (now: Date) => (now >= NOW ? due : []);
    (ClientRequestClaimRepo as any).lapse = async (claim: typeof LAPSED, now: Date) => {
      lapsed.push({ claimId: claim.id, now });
      return lapseWins;
    };
    shown = "ROUTED";
    (ClientRequestRepo as any).shownStatus = async () => shown;
    (OrganizationRepo as any).writeAudit = async (data: any) => audits.push(data);
    (NotificationSvc as any).create = async (input: any) => notifications.push(input);
    (SecurityAuditSvc as any).record = async (input: any) => securityAudits.push(input);
    (socket as any).emitToUser = (userId: string, event: string, payload: unknown) => emitted.push([userId, event, payload]);
  });

  afterEach(() => restore.forEach((r) => r()));

  it("lapses a claim whose 24h hold is over", async () => {
    const result = await ClientRequestSweepQueue.tick(NOW);
    expect(result).to.deep.include({ lapsed: 1 });
    expect(lapsed).to.deep.equal([{ claimId: "claim-1", now: NOW }]);
  });

  it("tells a UK lawyer the request closed, with nothing about a quote or other lawyers; a KR lawyer in Korean", async () => {
    await ClientRequestSweepQueue.tick(NOW);
    expect(notifications[0]).to.deep.include({ title: "A client request closed", message: "The 24 hours ran out before you approved the request, so it has closed. You can no longer see the names." });

    notifications = [];
    lawyerSite = "KR";
    await ClientRequestSweepQueue.tick(NOW);
    expect(notifications[0]).to.deep.include({ title: "검토 시간이 끝났습니다", message: "24시간 안에 사건을 승인하지 않아 요청이 종료되었습니다." });
  });

  it("tells the lawyer their hold ended, in the bell and live, and the client the request moved", async () => {
    await ClientRequestSweepQueue.tick(NOW);

    expect(notifications).to.have.length(1);
    expect(notifications[0]).to.deep.include({ userId: "lawyer-1", type: "CLIENT_REQUEST", link: "/homepage/client-requests" });
    expect(notifications[0]).to.not.have.property("organizationId");
    const updates = emitted.filter(([, event]) => event === "client-request:updated");
    expect(updates.map(([userId]) => userId).sort()).to.deep.equal(["client-1", "lawyer-1"]);
    expect(updates[0]![2]).to.deep.equal({ requestId: "req-1", status: "ROUTED", updatedAt: NOW.toISOString() });
  });

  it("sends EXPIRED to both Korean participants and records the selected lawyer’s timeout in Korean", async () => {
    due = [{ ...LAPSED, request: { ...LAPSED.request, consentVersion: KR_CONSULTATION_VERSION } }];
    await ClientRequestSweepQueue.tick(NOW);
    expect(notifications).to.have.length(1);
    expect(notifications[0]).to.include({ userId: "lawyer-1", link: "/homepage/client-requests" });
    expect(notifications[0].title).to.contain("만료");
    expect(notifications[0].message).to.contain("지정 상담 요청이 종료되었습니다.");
    expect(notifications[0].message).not.to.match(/다른 변호사|견적/);
    const updates = emitted.filter(([, event]) => event === "client-request:updated");
    expect(updates.map(([user]) => user)).to.have.members(["client-1", "lawyer-1"]);
    expect(updates.map(([, , data]) => data.status)).to.deep.equal(["EXPIRED", "EXPIRED"]);
  });

  it("tells the client QUOTED, not ROUTED, when another lawyer's quote is still on it (several lawyers)", async () => {
    shown = "QUOTED";
    await ClientRequestSweepQueue.tick(NOW);
    const updates = emitted.filter(([, event]) => event === "client-request:updated");
    expect(updates.find(([userId]) => userId === "client-1")![2]).to.deep.include({ status: "QUOTED" });
    expect(updates.find(([userId]) => userId === "lawyer-1")![2]).to.deep.include({ status: "ROUTED" });
  });

  it("records the lapse on the client's case and in the security audit log, with no actor", async () => {
    await ClientRequestSweepQueue.tick(NOW);

    expect(audits[0]).to.deep.include({ caseId: "case-1", action: "client_request.claim_lapsed" });
    expect(securityAudits[0]).to.deep.include({ action: "client_request.claim_lapsed", actorId: null, organizationId: "org-1", caseId: "case-1" });
  });

  it("tells nobody when something else already moved the request on", async () => {
    lapseWins = false;
    const result = await ClientRequestSweepQueue.tick(NOW);

    expect(result).to.deep.include({ lapsed: 0 });
    expect(notifications).to.deep.equal([]);
    expect(emitted).to.deep.equal([]);
    expect(securityAudits).to.deep.equal([]);
  });

  it("lapses, expires quotes, then expires, reminds, writes missing briefs, announces, closes unanswered finished engagements, releases earnings and resumes stalled payouts, and says how many of each", async () => {
    (ClientRequestClaimRepo as any).lapse = async () => (steps.push("lapse"), true);
    (ClientRequestNotifySvc as any).expireDue = async () => (steps.push("expire"), 2);
    (ClientRequestNotifySvc as any).remindDue = async () => (steps.push("remind"), 3);
    (ClientRequestNotifySvc as any).announceDue = async () => (steps.push("announce"), 4);
    (ClientRequestBriefSvc as any).retryDue = async () => (steps.push("brief-retry"), 8);

    unpaid = [UNPAID];
    (ClientRequestClaimRepo as any).lapseUnpaid = async () => (steps.push("unpaid"), true);

    (QuotationPaymentSvc as any).expireDue = async () => (steps.push("quote-expiry"), 5);
    (EngagementCompletionSvc as any).closeDue = async () => (steps.push("complete"), 9);
    (WalletSvc as any).releaseDue = async () => (steps.push("release"), 6);
    (WalletSvc as any).resumeStalledPayouts = async () => (steps.push("resume-payouts"), 7);

    expect(await ClientRequestSweepQueue.tick(NOW)).to.deep.equal({ lapsed: 1, unpaid: 1, quotesExpired: 5, expired: 2, reminded: 3, briefs: 8, announced: 4, completed: 9, released: 6, payoutsResumed: 7 });
    expect(steps).to.deep.equal(["lapse", "unpaid", "quote-expiry", "expire", "remind", "brief-retry", "announce", "complete", "release", "resume-payouts"]);
  });

  it("still runs the later steps when one fails", async () => {
    (ClientRequestNotifySvc as any).expireDue = async () => {
      throw new Error("database gone");
    };
    (ClientRequestNotifySvc as any).announceDue = async () => (steps.push("announce"), 1);
    expect(await ClientRequestSweepQueue.tick(NOW)).to.deep.include({ lapsed: 1, expired: 0, announced: 1 });
  });

  describe("a confirmed request whose fee never went through (#933)", () => {
    beforeEach(() => {
      due = [];
      unpaid = [UNPAID];
    });

    it("goes back to other lawyers", async () => {
      expect(await ClientRequestSweepQueue.tick(NOW)).to.deep.include({ unpaid: 1 });
      expect(unpaidReleased).to.deep.equal(["req-2"]);
    });

    it("tells the lawyer why, and both sides live", async () => {
      await ClientRequestSweepQueue.tick(NOW);
      expect(notifications).to.have.length(1);
      expect(notifications[0]).to.deep.include({ userId: "lawyer-2", type: "CLIENT_REQUEST", title: "A client request went back to other lawyers" });
      expect(notifications[0].message).to.include("introduction fee couldn't be charged for 48 hours");
      const updates = emitted.filter(([, event]) => event === "client-request:updated");
      expect(updates.map(([userId]) => userId).sort()).to.deep.equal(["client-2", "lawyer-2"]);
      expect(updates[0]![2]).to.deep.equal({ requestId: "req-2", status: "ROUTED", updatedAt: NOW.toISOString() });
    });

    it("records it as the hold lapsing, with the reason", async () => {
      await ClientRequestSweepQueue.tick(NOW);
      expect(audits[0]).to.deep.include({ caseId: "case-2", action: "client_request.claim_lapsed" });
      expect(audits[0].payload).to.deep.include({ requestId: "req-2", chargeId: "fee-1", reason: "fee_unpaid" });
      expect(securityAudits[0]).to.deep.include({ action: "client_request.claim_lapsed", actorId: null, targetId: "lawyer-2", caseId: "case-2" });
    });

    it("tells nobody when a retry or the client got there first", async () => {
      unpaidWins = false;
      expect(await ClientRequestSweepQueue.tick(NOW)).to.deep.include({ unpaid: 0 });
      expect(notifications).to.deep.equal([]);
      expect(emitted).to.deep.equal([]);
    });
  });

  it("keeps going when one lapse fails", async () => {
    due = [{ ...LAPSED, id: "claim-broken" }, LAPSED];
    (ClientRequestClaimRepo as any).lapse = async (claim: typeof LAPSED) => {
      if (claim.id === "claim-broken") throw new Error("connection reset");
      return true;
    };
    expect(await ClientRequestSweepQueue.tick(NOW)).to.deep.include({ lapsed: 1 });
  });
});

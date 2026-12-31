/** ClientRequestNotifySvc — telling people about client requests (#510): announcing a request to
 * the lawyers it's routed to, expiring one nobody claimed in 48h (ops get a digest), and reminding
 * a lawyer 2h before their hold ends. No live Postgres: repositories, the mailer and the template
 * renderer are monkeypatched, same idiom as test/account-deletion-queue.spec.ts. The guards that
 * stop anything being sent twice run against the database in
 * test/client-request-claim-repository.spec.ts. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import ClientRequestNotifySvc from "../src/services/client-request-notify.service";
import ClientRequestRepo from "../src/repositories/client-request.repository";
import ClientRequestClaimRepo from "../src/repositories/client-request-claim.repository";
import LawyerProfileRepo from "../src/repositories/lawyer-profile.repository";
import ClientRequestMatchingSvc from "../src/services/client-request-matching.service";
import NotificationSvc from "../src/services/notification.service";
import * as socket from "../src/lib/socket";
import * as mailerModule from "../src/utils/mailer";
import * as templateModule from "../src/utils/template";
import prisma from "../src/lib/prisma";
import { OPS_ALERT_EMAILS, USER_APP_URL } from "../src/config";

/** Saves the named statics so afterEach can put them back. Spreading a class copies none of its
 * static methods, so `{ ...Repo }` would restore nothing. */
function stash<T extends object>(target: T, keys: (keyof T)[]) {
  const saved = keys.map((k) => [k, target[k]] as const);
  return () => saved.forEach(([k, v]) => ((target as any)[k] = v));
}

const NOW = new Date("2026-10-22T09:00:00.000Z");
const HOUR_MS = 60 * 60 * 1000;
const BRIEF = { summary: "Dismissed by text after raising a grievance.", caseAreas: ["Employment"], ukJurisdiction: "England and Wales", urgency: "URGENT" };

describe("ClientRequestNotifySvc", () => {
  let restore: (() => void)[];
  let announceable: Set<string>;
  let emitted: [string, string, any][];
  let notifications: any[];
  let emails: { to: string; subject: string; html?: string }[];
  let rendered: { name: string; vars: Record<string, unknown> }[];
  let eligible: string[];
  let opsBefore: string[];

  const request = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    caseId: `case-${id}`,
    clientId: `client-${id}`,
    brief: BRIEF,
    routedAt: new Date(NOW.getTime() - 48 * HOUR_MS),
    routingExpiresAt: new Date(NOW.getTime() - 60_000),
    case: { caseAreas: ["EMPLOYMENT"], ukJurisdiction: "England and Wales" },
    client: { email: `client-${id}@example.com` },
    ...overrides,
  });

  beforeEach(() => {
    restore = [
      stash(ClientRequestRepo, ["claimAnnouncement", "findForAnnouncement", "findUnannounced", "findExpired", "expire"]),
      stash(ClientRequestClaimRepo, ["findDueReminders", "markReminderSent"]),
      stash(LawyerProfileRepo, ["findEmails"]),
      stash(ClientRequestMatchingSvc, ["eligibleLawyerIds"]),
      stash(NotificationSvc, ["create"]),
      stash(socket, ["emitToUser"]),
      stash(mailerModule, ["sendEmail"]),
      stash(templateModule, ["renderTemplate"]),
    ];
    opsBefore = [...OPS_ALERT_EMAILS];
    OPS_ALERT_EMAILS.splice(0, OPS_ALERT_EMAILS.length, "ops@example.com");
    announceable = new Set(["req-1"]);
    emitted = [];
    notifications = [];
    emails = [];
    rendered = [];
    eligible = ["lawyer-a", "lawyer-b"];

    (ClientRequestRepo as any).claimAnnouncement = async (id: string) => announceable.delete(id);
    (ClientRequestRepo as any).findForAnnouncement = async (id: string) => request(id, { routingExpiresAt: new Date(NOW.getTime() + 47 * HOUR_MS) });
    (ClientRequestMatchingSvc as any).eligibleLawyerIds = async () => eligible;
    (LawyerProfileRepo as any).findEmails = async (ids: string[]) => ids.map((id) => ({ id, email: `${id}@example.com` }));
    (NotificationSvc as any).create = async (input: any) => notifications.push(input);
    (socket as any).emitToUser = (userId: string, event: string, payload: unknown) => emitted.push([userId, event, payload]);
    (templateModule as any).renderTemplate = async (name: string, vars: Record<string, unknown>) => {
      rendered.push({ name, vars });
      return `<html>${name} ${JSON.stringify(vars)}</html>`;
    };
    (mailerModule as any).sendEmail = async (mail: { to: string; subject: string; html?: string }) => {
      emails.push(mail);
      return "sent";
    };
  });

  afterEach(() => {
    restore.forEach((r) => r());
    OPS_ALERT_EMAILS.splice(0, OPS_ALERT_EMAILS.length, ...opsBefore);
  });

  describe("announce", () => {
    it("tells every matching lawyer: live, in the bell and by email", async () => {
      expect(await ClientRequestNotifySvc.announce("req-1", NOW)).to.equal(2);

      const live = emitted.filter(([, event]) => event === "client-request:new");
      expect(live.map(([userId]) => userId)).to.deep.equal(["lawyer-a", "lawyer-b"]);
      expect(live[0]![2]).to.deep.equal({
        requestId: "req-1",
        caseAreas: ["Employment"],
        ukJurisdiction: "England and Wales",
        urgency: "URGENT",
        routingExpiresAt: new Date(NOW.getTime() + 47 * HOUR_MS).toISOString(),
      });
      expect(notifications.map((n) => n.userId)).to.deep.equal(["lawyer-a", "lawyer-b"]);
      expect(notifications[0]).to.deep.include({ type: "CLIENT_REQUEST", link: "/homepage/client-requests" });
      expect(notifications[0]).to.not.have.property("organizationId");
      expect(emails.map((e) => e.to)).to.deep.equal(["lawyer-a@example.com", "lawyer-b@example.com"]);
      expect(rendered[0]!.name).to.equal("client-request-new");
    });

    it("emails the area, the part of the UK and the urgency, never the brief's summary", async () => {
      await ClientRequestNotifySvc.announce("req-1", NOW);

      expect(rendered[0]!.vars).to.deep.include({ practiceArea: "Employment", ukJurisdiction: "England and Wales", urgency: "Urgent: a deadline within 7 days" });
      expect(emails[0]!.subject).to.equal("New client request: Employment, England and Wales");
      for (const mail of emails) expect(JSON.stringify(mail)).to.not.include("grievance");
    });

    it("tells nobody when it was already announced, or isn't routed with a brief yet", async () => {
      announceable.clear();
      expect(await ClientRequestNotifySvc.announce("req-1", NOW)).to.equal(0);
      expect(emitted).to.deep.equal([]);
      expect(emails).to.deep.equal([]);
      expect(notifications).to.deep.equal([]);
    });

    it("keeps telling the others when one lawyer's email fails", async () => {
      (mailerModule as any).sendEmail = async (mail: { to: string }) => {
        if (mail.to === "lawyer-a@example.com") throw new Error("mailbox unavailable");
        emails.push(mail as any);
        return "sent";
      };
      await ClientRequestNotifySvc.announce("req-1", NOW);
      expect(emails.map((e) => e.to)).to.deep.equal(["lawyer-b@example.com"]);
      expect(notifications).to.have.length(2);
    });

    it("announceDue announces every routed request nobody has been told about", async () => {
      announceable = new Set(["req-1", "req-2"]);
      (ClientRequestRepo as any).findUnannounced = async () => [{ id: "req-1" }, { id: "req-2" }, { id: "req-gone" }];
      expect(await ClientRequestNotifySvc.announceDue(NOW)).to.equal(2);
    });
  });

  describe("a request the client sent to one lawyer by name", () => {
    let ends: boolean;

    beforeEach(() => {
      restore.push(stash(ClientRequestRepo, ["endDirect"]));
      ends = true;
      (ClientRequestRepo as any).endDirect = async () => ends;
    });

    it("is announced to that lawyer as asked for them", async () => {
      (ClientRequestRepo as any).findForAnnouncement = async (id: string) => request(id, { requestedOnly: true, routingExpiresAt: new Date(NOW.getTime() + 23 * HOUR_MS) });
      eligible = ["lawyer-a"];
      await ClientRequestNotifySvc.announce("req-1", NOW);
      expect(emails[0]!.subject).to.equal("A client asked for you: Employment, England and Wales");
      expect(rendered[0]!.vars).to.deep.include({ askedForYou: true });
      expect(notifications[0]).to.deep.include({ title: "A client asked for you" });
    });

    it("tells the lawyer what happens at the deadline: it closes, it does not go to other lawyers, and nothing about a quote", async () => {
      (ClientRequestRepo as any).findForAnnouncement = async (id: string) => request(id, { requestedOnly: true, routingExpiresAt: new Date(NOW.getTime() + 23 * HOUR_MS) });
      eligible = ["lawyer-a"];
      await ClientRequestNotifySvc.announce("req-1", NOW);
      const text = (emails[0] as any).text as string;
      expect(text).to.include("Please accept or pass by").and.to.include("the request closes and the client may ask someone else");
      expect(text).to.not.match(/quote|other lawyers/i);
      expect(String(rendered[0]!.vars.namedParagraph)).to.include("you have 24 hours to approve").and.to.not.match(/quote|other lawyers/i);
    });

    it("KR: the same, in Korean, text only", async () => {
      (ClientRequestRepo as any).findForAnnouncement = async (id: string) =>
        request(id, { requestedOnly: true, routingExpiresAt: new Date(NOW.getTime() + 23 * HOUR_MS), client: { email: "c@example.com", tenant: { code: "KR" } } });
      eligible = ["lawyer-a"];
      await ClientRequestNotifySvc.announce("req-1", NOW);
      const mail = emails[0] as any;
      expect(mail.text).to.include("그 시간이 지나면 요청은 종료됩니다");
      expect(mail.text).to.not.match(/견적|다른 변호사/);
      expect(mail.html).to.equal(undefined);
    });

    it("endDirect ends it when the lawyer passes: it is not announced to every matching lawyer, and the sweep expires it", async () => {
      expect(await ClientRequestNotifySvc.endDirect("req-1", NOW)).to.equal(true);
      expect(emitted).to.deep.equal([]);
      expect(emails).to.deep.equal([]);
    });

    it("endDirect does nothing when a lawyer got on it first or it had already ended", async () => {
      ends = false;
      expect(await ClientRequestNotifySvc.endDirect("req-1", NOW)).to.equal(false);
    });
  });

  describe("tellClientApproved", () => {
    let site: string;
    let realFindUnique: unknown;
    const input = { requestId: "req-1", caseId: "case-1", clientId: "client-1", lawyerName: "Lena Lawyer" };

    beforeEach(() => {
      restore.push(stash(LawyerProfileRepo, ["findLawyerTenant"]));
      site = "UK";
      (LawyerProfileRepo as any).findLawyerTenant = async () => ({ role: "USER", tenantCode: site });
      realFindUnique = (prisma.user as any).findUnique;
      (prisma.user as any).findUnique = async () => ({ email: "client-1@example.com" });
    });
    afterEach(() => {
      (prisma.user as any).findUnique = realFindUnique;
    });

    it("UK: a bell and an email with the lawyer's name and a link to the case, and no fee or quote wording", async () => {
      await ClientRequestNotifySvc.tellClientApproved(input);
      expect(notifications).to.deep.equal([{ userId: "client-1", type: "CLIENT_REQUEST", title: "Lena Lawyer approved your case", message: notifications[0].message, link: "/cases/case-1" }]);
      expect(rendered.map((r) => r.name)).to.deep.equal(["client-request-approved-client"]);
      expect(emails).to.have.length(1);
      expect(emails[0]).to.deep.include({ to: "client-1@example.com", subject: "Lena Lawyer approved your case" });
      expect(JSON.stringify([notifications, emails])).to.not.match(/quote|quotation|estimate|platform fee|introduction fee|intro fee|£50|through ilovelawyer|via ilovelawyer|\bpay (them )?(here|on ilovelawyer)|up to (3|three)|other matching lawyers|goes? (back )?to other lawyers|48 ?(h|hr|hours)|wallet|payout|earnings|escrow|referral fee/i);
      // The draft (Wren) says the fee is between lawyer and client, and that ilovelawyer takes no part.
      expect(notifications[0].message).to.include("directly").and.to.include("takes no part");
    });

    it("KR: in Korean, text only", async () => {
      site = "KR";
      await ClientRequestNotifySvc.tellClientApproved(input);
      expect(notifications[0].title).to.match(/[가-힣]/);
      expect(rendered).to.deep.equal([]);
      expect(emails).to.have.length(1);
      expect(emails[0]!.subject).to.match(/[가-힣]/);
      expect((emails[0] as any).html).to.equal(undefined);
    });

    it("doesn't throw when the email can't be sent", async () => {
      (mailerModule as any).sendEmail = async () => {
        throw new Error("mailbox unavailable");
      };
      await ClientRequestNotifySvc.tellClientApproved(input);
      expect(notifications).to.have.length(1);
    });
  });

  describe("a PH client's refund and closed-engagement emails", () => {
    let realFindUnique: unknown;
    let userApp: string[];
    const UK_CLIENT = "https://uk-client.ilovelawyer.com";
    const PH_CLIENT = "https://ph-client.ilovelawyer.com";

    beforeEach(() => {
      restore.push(stash(LawyerProfileRepo, ["findLawyerTenant"]));
      (LawyerProfileRepo as any).findLawyerTenant = async () => ({ role: "USER", tenantCode: "PH" });
      realFindUnique = (prisma.user as any).findUnique;
      (prisma.user as any).findUnique = async () => ({ email: "client-1@example.com" });
      userApp = [...USER_APP_URL];
      USER_APP_URL.splice(0, USER_APP_URL.length, UK_CLIENT, PH_CLIENT);
    });
    afterEach(() => {
      (prisma.user as any).findUnique = realFindUnique;
      USER_APP_URL.splice(0, USER_APP_URL.length, ...userApp);
    });

    it("link to the case on the PH client app, the only site the client can sign in on", async () => {
      await ClientRequestNotifySvc.tellClientRefunded({ requestId: "req-1", caseId: "case-1", clientId: "client-1", refundedMinor: 500, paidMinor: 500 });
      await ClientRequestNotifySvc.tellClientClosed({ requestId: "req-1", caseId: "case-1", clientId: "client-1", lawyerName: "Lena Lawyer", exit: null });
      expect(emails).to.have.length(2);
      for (const mail of emails as any[]) {
        expect(mail.text).to.include(`${PH_CLIENT}/cases/case-1`);
        expect(mail.text).to.not.include(UK_CLIENT);
      }
    });
  });

  describe("expireDue", () => {
    let expirable: Set<string>;
    beforeEach(() => {
      expirable = new Set(["req-1", "req-2"]);
      (ClientRequestRepo as any).findExpired = async () => [request("req-1"), request("req-2", { case: { caseAreas: ["FAMILY"], ukJurisdiction: "Scotland" } })];
      // No lawyer on these two: they expired unclaimed.
      (ClientRequestRepo as any).expire = async (id: string) => (expirable.delete(id) ? [] : null);
    });

    it("tells each lawyer who was on it that the request closed, with no word of a quote", async () => {
      (ClientRequestRepo as any).findExpired = async () => [request("req-1", { pickByAt: new Date(NOW.getTime() - 1000) })];
      (ClientRequestRepo as any).expire = async () => ["lawyer-quoted", "lawyer-a"];

      expect(await ClientRequestNotifySvc.expireDue(NOW)).to.equal(0); // the client let it lapse: no ops digest
      const toLawyers = emitted.filter(([userId, event]) => event === "client-request:updated" && userId !== "client-req-1");
      expect(toLawyers.map(([userId]) => userId)).to.deep.equal(["lawyer-quoted", "lawyer-a"]);
      expect(toLawyers[0]![2]).to.deep.include({ requestId: "req-1", status: "EXPIRED" });
      expect(notifications.map((n) => n.userId)).to.deep.equal(["lawyer-quoted", "lawyer-a"]);
      expect(notifications[0]).to.deep.include({ title: "A client request closed" });
      expect(JSON.stringify(notifications.map((n) => [n.title, n.message]))).to.not.match(/quote|quotation|estimate|platform fee|introduction fee|intro fee|£50|through ilovelawyer|via ilovelawyer|\bpay (them )?(here|on ilovelawyer)|up to (3|three)|other matching lawyers|goes? (back )?to other lawyers|48 ?(h|hr|hours)|wallet|payout|earnings|escrow|referral fee/i);
    });

    it("expires a request nobody claimed in 48h, and tells its lawyers and the client", async () => {
      expect(await ClientRequestNotifySvc.expireDue(NOW)).to.equal(2);

      const taken = emitted.filter(([, event]) => event === "client-request:taken");
      expect(taken.filter(([, , p]) => p.requestId === "req-1").map(([userId]) => userId)).to.deep.equal(["lawyer-a", "lawyer-b"]);
      const updated = emitted.filter(([, event]) => event === "client-request:updated");
      expect(updated[0]).to.deep.equal(["client-req-1", "client-request:updated", { requestId: "req-1", status: "EXPIRED", updatedAt: NOW.toISOString() }]);
      const toClient = emails.find((e) => e.to === "client-req-1@example.com");
      expect(toClient).to.not.equal(undefined);
      const clientMail = rendered.find((r) => r.name === "client-request-expired-client")!;
      expect(String(clientMail.vars.caseLink)).to.match(/\/cases\/case-req-1$/);
    });

    it("tells the client the lawyer they chose didn't take it on in 24 hours, with no 48 hours and no quote; a KR client in Korean", async () => {
      await ClientRequestNotifySvc.expireDue(NOW);
      const uk = emails.find((e) => e.to === "client-req-1@example.com") as any;
      expect(uk.subject).to.equal("Your lawyer request has closed");
      expect(uk.text).to.include("The solicitor you chose didn't take on your request within 24 hours, so it has closed.").and.to.not.match(/48|quote/i);

      emails.length = 0;
      (ClientRequestRepo as any).findExpired = async () => [request("req-1", { client: { email: "kr-client@example.com", tenant: { code: "KR" } } })];
      expirable.add("req-1");
      await ClientRequestNotifySvc.expireDue(NOW);
      const kr = emails.find((e) => e.to === "kr-client@example.com") as any;
      expect(kr.subject).to.equal("이번 요청이 종료되었습니다");
      expect(kr.text).to.include("24시간 안에 사건을 승인하지 않아 요청이 종료되었습니다").and.to.not.match(/48시간|견적/);
    });

    it("does not say 'you chose' to a client of an old broadcast request, and tells ops the right hours for each kind", async () => {
      const mails = (to: string) => emails.find((e) => e.to === to) as any;
      (ClientRequestRepo as any).findExpired = async () => [
        request("req-1", { requestedOnly: true }),
        request("req-2", { requestedOnly: false, client: { email: "old-broadcast@example.com" } }),
        request("req-3", { requestedOnly: false, client: { email: "kr-old@example.com", tenant: { code: "KR" } } }),
      ];
      expirable.add("req-1");
      expirable.add("req-2");
      expirable.add("req-3");
      await ClientRequestNotifySvc.expireDue(NOW);

      expect(mails("client-req-1@example.com").text).to.include("The solicitor you chose didn't take on your request within 24 hours");
      const old = mails("old-broadcast@example.com");
      expect(old.text).to.include("No lawyer took on your request in time").and.to.not.match(/you chose|you asked|24 hours|48/i);
      const krOld = mails("kr-old@example.com");
      expect(krOld.text).to.match(/[가-힣]/).and.to.not.match(/선택하신|24시간|48시간|견적/);

      const digest = rendered.filter((r) => r.name === "client-request-expired-ops").pop()!;
      const windows = (digest.vars.requests as { id: string; window: string }[]).map((r) => `${r.id}:${r.window}`).sort();
      expect(windows).to.deep.equal(["req-1:24 hours", "req-2:48 hours", "req-3:48 hours"]);
    });

    it("sends ops one digest for the run, listing each expired request", async () => {
      await ClientRequestNotifySvc.expireDue(NOW);

      const toOps = emails.filter((e) => e.to === "ops@example.com");
      expect(toOps).to.have.length(1);
      expect(toOps[0]!.subject).to.equal("2 client requests expired unclaimed");
      const digest = rendered.find((r) => r.name === "client-request-expired-ops")!;
      expect((digest.vars.requests as any[]).map((r) => r.id)).to.deep.equal(["req-1", "req-2"]);
      expect((digest.vars.requests as any[])[1]).to.deep.include({ practiceArea: "Family", ukJurisdiction: "Scotland", matchingLawyers: 2 });
    });

    it("leaves out a request something else moved on, and sends no digest when nothing expired", async () => {
      expirable.clear();
      expect(await ClientRequestNotifySvc.expireDue(NOW)).to.equal(0);
      expect(emails).to.deep.equal([]);
      expect(emitted).to.deep.equal([]);
    });

    it("with no ops address set, still expires but sends no digest", async () => {
      OPS_ALERT_EMAILS.splice(0, OPS_ALERT_EMAILS.length);
      expect(await ClientRequestNotifySvc.expireDue(NOW)).to.equal(2);
      expect(emails.filter((e) => e.to === "ops@example.com")).to.deep.equal([]);
    });
  });

  describe("tellCaseDeleted (#994)", () => {
    it("tells every lawyer on the request or routed it live, and puts it in the bell of the ones who were on it", async () => {
      await ClientRequestNotifySvc.tellCaseDeleted({ requestId: "req-1", heldBy: ["lawyer-a", "lawyer-c"], matching: ["lawyer-b"] });

      expect(emitted).to.deep.equal([
        ["lawyer-a", "client-request:deleted", { requestId: "req-1" }],
        ["lawyer-c", "client-request:deleted", { requestId: "req-1" }],
        ["lawyer-b", "client-request:deleted", { requestId: "req-1" }],
      ]);
      expect(notifications.map((n) => n.userId)).to.deep.equal(["lawyer-a", "lawyer-c"]);
      expect(notifications[0]).to.deep.include({ type: "CLIENT_REQUEST", title: "The client deleted this case", link: "/homepage/client-requests" });
      expect(notifications[0].message).to.include("no longer available");
    });

    it("sends the live events even when a bell notification can't be made", async () => {
      (NotificationSvc as any).create = async () => {
        throw new Error("database down");
      };
      await ClientRequestNotifySvc.tellCaseDeleted({ requestId: "req-1", heldBy: ["lawyer-a"], matching: ["lawyer-b"] });
      expect(emitted.map(([userId]) => userId)).to.deep.equal(["lawyer-a", "lawyer-b"]);
    });

    it("tells nobody when no lawyer was on the request or routed it", async () => {
      await ClientRequestNotifySvc.tellCaseDeleted({ requestId: "req-1", heldBy: [], matching: [] });
      expect(emitted).to.deep.equal([]);
      expect(notifications).to.deep.equal([]);
    });
  });

  describe("remindDue", () => {
    const DUE = { id: "claim-1", requestId: "req-1", lawyerId: "lawyer-a", expiresAt: new Date(NOW.getTime() + 2 * HOUR_MS - 60_000), lawyer: { email: "lawyer-a@example.com" } };
    let unsent: Set<string>;
    beforeEach(() => {
      unsent = new Set(["claim-1"]);
      (ClientRequestClaimRepo as any).findDueReminders = async () => [DUE];
      (ClientRequestClaimRepo as any).markReminderSent = async (id: string) => unsent.delete(id);
    });

    it("tells a UK lawyer to approve before the hold ends or the request closes, and a KR lawyer the same in Korean", async () => {
      await ClientRequestNotifySvc.remindDue(NOW);
      const uk = emails[0] as any;
      expect(uk.text).to.include("Check for conflicts and approve it before then, or the request closes.");
      expect(uk.text).to.not.match(/quote|other lawyers/i);
      expect(String(rendered[0]!.vars.reminderParagraph)).to.include("approve").and.to.not.match(/quote|other lawyers/i);

      emails.length = 0;
      unsent = new Set(["claim-1"]);
      const realTenant = LawyerProfileRepo.findLawyerTenant;
      (LawyerProfileRepo as any).findLawyerTenant = async () => ({ role: "LAWYER", tenantCode: "KR" });
      try {
        await ClientRequestNotifySvc.remindDue(NOW);
      } finally {
        (LawyerProfileRepo as any).findLawyerTenant = realTenant;
      }
      const kr = emails[0] as any;
      expect(kr.subject).to.equal("의뢰 요청 수락 시간이 2시간 후 끝납니다");
      expect(kr.text).to.include("그 전에 사건을 승인하지 않으면 요청이 종료되고").and.to.not.match(/견적|다른 변호사/);
    });

    it("reminds the lawyer holding it, live and by email, 2h before their hold ends", async () => {
      expect(await ClientRequestNotifySvc.remindDue(NOW)).to.equal(1);

      expect(emitted).to.deep.equal([["lawyer-a", "client-request:claim-expiring", { requestId: "req-1", claimExpiresAt: DUE.expiresAt.toISOString() }]]);
      expect(emails.map((e) => e.to)).to.deep.equal(["lawyer-a@example.com"]);
      expect(rendered[0]!.name).to.equal("client-request-claim-expiring");
    });

    it("never reminds twice", async () => {
      await ClientRequestNotifySvc.remindDue(NOW);
      emitted = [];
      emails = [];
      expect(await ClientRequestNotifySvc.remindDue(NOW)).to.equal(0);
      expect(emitted).to.deep.equal([]);
      expect(emails).to.deep.equal([]);
    });
  });
});

/** ClientRequestLawyerSvc — the lawyer app's side of client requests (#511): the inbox, joining a
 * request (Accept: up to 3 lawyers at once since phase 5, each with 24h to quote), and passing on one. No live Postgres: repositories are
 * monkeypatched with an in-memory world, same idiom as test/client-request.spec.ts. The race
 * itself is proven against the database in test/client-request-claim-repository.spec.ts. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import ClientRequestLawyerSvc, { type LawyerContext } from "../src/services/client-request-lawyer.service";
import { caseAreasOf } from "../src/services/client-request-matching.service";
import ClientRequestRepo from "../src/repositories/client-request.repository";
import { shownStatus } from "../src/utils/client-request-status";
import ClientRequestClaimRepo from "../src/repositories/client-request-claim.repository";
import LawyerProfileRepo from "../src/repositories/lawyer-profile.repository";
import OrganizationRepo from "../src/repositories/organization.repository";
import ClientRequestBriefSvc from "../src/services/client-request-brief.service";
import ClientRequestNotifySvc from "../src/services/client-request-notify.service";
import SecurityAuditSvc from "../src/services/security-audit.service";
import AccountLimitsSvc from "../src/services/account-limits.service";
import HttpError from "../src/utils/http-error";
import * as socket from "../src/lib/socket";

const HOUR_MS = 60 * 60 * 1000;

/** Saves the named statics so afterEach can put them back. Spreading a class copies none of its
 * static methods, so `{ ...Repo }` would restore nothing. */
function stash<T extends object>(target: T, keys: (keyof T)[]) {
  const saved = keys.map((k) => [k, target[k]] as const);
  return () => saved.forEach(([k, v]) => ((target as any)[k] = v));
}

async function errorOf(promise: Promise<unknown>): Promise<{ status?: number; code?: string; details?: any } | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err: any) {
    return { status: err.statusCode, code: err.code, details: err.details };
  }
}

const me: LawyerContext = { userId: "lawyer-me", organizationId: "org-me", tenantCode: "UK" };

const PROFILE = {
  userId: "lawyer-me",
  verificationStatus: "VERIFIED",
  acceptingRequests: true,
  enabledByOrganization: true,
  pausedUntil: null as Date | null,
  capacityLimit: null as number | null,
  practiceAreas: [{ id: "uk-employment", name: "Employment Law", caseArea: "EMPLOYMENT", isActive: true, sortOrder: 0 }],
  qualifiedJurisdictions: ["England and Wales"],
};

const BRIEF = { summary: "Dismissed after raising a grievance.", caseAreas: ["Employment"], ukJurisdiction: "England and Wales", urgency: "SOON" };

describe("ClientRequestLawyerSvc", () => {
  let restore: (() => void)[];

  let requests: Map<string, any>;
  let claims: any[];
  /** The reasons lawyers gave when passing (ClientRequestPass rows). */
  let passes: { requestId: string; lawyerId: string; reason: string | null; note: string | null }[];
  let profiles: Map<string, any>;
  let roles: Map<string, string>;
  let openCounts: Map<string, number>;
  let emitted: [string, string, any][];
  let audits: any[];
  let securityAudits: any[];

  /** A request routed 1h ago to the case's practice area and jurisdiction, sent by the client to
   * "lawyer-me" by name (every new request names one lawyer; only that lawyer may join it). */
  function routed(id: string, overrides: Record<string, unknown> = {}) {
    const row = {
      requestedOnly: true,
      requestedLawyerId: "lawyer-me",
      id,
      caseId: `case-${id}`,
      clientId: `client-${id}`,
      status: "ROUTED",
      brief: BRIEF,
      routedAt: new Date(Date.now() - HOUR_MS),
      routingExpiresAt: new Date(Date.now() + 47 * HOUR_MS),
      excludedLawyerIds: [] as string[],
      createdAt: new Date(Date.now() - HOUR_MS),
      updatedAt: new Date(),
      case: { caseAreas: ["EMPLOYMENT"], ukJurisdiction: "England and Wales" },
      // A UK client: the request's site (toDto's workflow, offeredTo's site check).
      client: { tenant: { code: "UK" } },
      ...overrides,
    };
    requests.set(id, row);
    return row;
  }

  /** The lawyers who'd currently match a request: every verified, matching profile not excluded. */
  function matchingLawyers(r: any) {
    return [...profiles.values()]
      .filter((p) => p.verificationStatus === "VERIFIED" && p.acceptingRequests && !r.excludedLawyerIds.includes(p.userId))
      .filter((p) => r.case.caseAreas.some((a: string) => caseAreasOf(p.practiceAreas).includes(a)) && p.qualifiedJurisdictions.includes(r.case.ukJurisdiction))
      .map((p) => p.userId);
  }

  // No per-case fee charges in this world (#513): nothing here is confirmed.
  const withClaims = (r: any) => ({ ...r, charges: [], claims: claims.filter((c) => c.requestId === r.id).map((c) => ({ ...c, lawyer: { id: c.lawyerId, name: `Name of ${c.lawyerId}` } })) });

  beforeEach(() => {
    restore = [
      stash(ClientRequestRepo, ["findForMatching", "findForLawyer", "listRoutedFor", "listHeldBy", "exclude", "shownStatus"]),
      stash(ClientRequestClaimRepo, ["claim"]),
      stash(LawyerProfileRepo, ["find", "findLawyerTenant", "findVerified", "countOpenForLawyers"]),
      stash(OrganizationRepo, ["writeAudit"]),
      stash(SecurityAuditSvc, ["record"]),
      stash(AccountLimitsSvc, ["assertCanTakeClientRequest"]),
      stash(ClientRequestBriefSvc, ["current"]),
      stash(socket, ["emitToUser"]),
    ];
    requests = new Map();
    claims = [];
    passes = [];
    profiles = new Map([
      ["lawyer-me", { ...PROFILE }],
      ["lawyer-other", { ...PROFILE, userId: "lawyer-other" }],
      ["lawyer-third", { ...PROFILE, userId: "lawyer-third" }],
      ["lawyer-fourth", { ...PROFILE, userId: "lawyer-fourth" }],
    ]);
    roles = new Map([
      ["lawyer-me", "LAWYER"],
      ["lawyer-other", "LAWYER"],
      ["lawyer-third", "LAWYER"],
      ["lawyer-fourth", "LAWYER"],
      ["client-x", "USER"],
    ]);
    openCounts = new Map();
    emitted = [];
    audits = [];
    securityAudits = [];

    (LawyerProfileRepo as any).find = async (userId: string) => profiles.get(userId) ?? null;
    (LawyerProfileRepo as any).findLawyerTenant = async (userId: string) => (roles.has(userId) ? { role: roles.get(userId), tenantCode: "UK" } : null);
    (LawyerProfileRepo as any).findVerified = async (exclude: string[]) =>
      [...profiles.values()].filter((p) => p.verificationStatus === "VERIFIED" && !exclude.includes(p.userId)).map((p) => ({ ...p, openCount: openCounts.get(p.userId) ?? 0 }));
    (LawyerProfileRepo as any).countOpenForLawyers = async (ids: string[]) => new Map(ids.map((id) => [id, openCounts.get(id) ?? 0]));
    (ClientRequestRepo as any).findForMatching = async (id: string) => {
      const r = requests.get(id);
      return r ? { excludedLawyerIds: r.excludedLawyerIds, requestedOnly: !!r.requestedOnly, requestedLawyerId: r.requestedLawyerId ?? null, case: r.case } : null;
    };
    (ClientRequestRepo as any).findForLawyer = async (id: string) => {
      const r = requests.get(id);
      return r ? withClaims(r) : null;
    };
    // Like the real query: the routed requests the client sent this lawyer by name, whatever their areas.
    (ClientRequestRepo as any).listRoutedFor = async (lawyerId: string, _country: string, now: Date) =>
      [...requests.values()]
        .filter((r) => r.status === "ROUTED" && r.brief && r.routingExpiresAt > now && !r.excludedLawyerIds.includes(lawyerId))
        .filter((r) => r.requestedOnly && r.requestedLawyerId === lawyerId)
        .sort((a, b) => b.routedAt - a.routedAt)
        .map(withClaims);
    (ClientRequestRepo as any).listHeldBy = async (lawyerId: string, view: "mine" | "history", page: number, limit: number) => {
      const held = [...requests.values()].filter((r) =>
        claims.some((c) => c.requestId === r.id && c.lawyerId === lawyerId && (view === "mine" ? c.outcome === null || (c.outcome === "ENGAGED" && r.status === "ENGAGED") : c.outcome !== null && !(c.outcome === "ENGAGED" && r.status === "ENGAGED")))
      );
      return { total: held.length, data: held.slice((page - 1) * limit, page * limit).map(withClaims) };
    };
    // What the client sees: the in-memory claims, by the same rule (utils/client-request-status).
    (ClientRequestRepo as any).shownStatus = async (id: string) => {
      const r = requests.get(id);
      return r ? shownStatus(r.status, claims.filter((c) => c.requestId === id)) : null;
    };
    // Like the real one, the reason is kept only by the call that excludes the lawyer.
    (ClientRequestRepo as any).exclude = async (id: string, lawyerId: string, said?: { reason: string | null; note: string | null }) => {
      const r = requests.get(id);
      if (r && !r.excludedLawyerIds.includes(lawyerId)) {
        r.excludedLawyerIds.push(lawyerId);
        if (said) passes.push({ requestId: id, lawyerId, ...said });
      }
    };
    // ClientRequestClaimRepo.claim's rules (proven against Postgres in its own spec): the request
    // stays ROUTED, up to 3 lawyers on it at once.
    (ClientRequestClaimRepo as any).claim = async (requestId: string, lawyerId: string, organizationId: string, now: Date = new Date()) => {
      const r = requests.get(requestId);
      if (!r || r.status !== "ROUTED" || r.routingExpiresAt <= now || r.excludedLawyerIds.includes(lawyerId)) return { refused: "CLOSED" };
      const open = claims.filter((c) => c.requestId === requestId && c.outcome === null);
      if (open.some((c) => c.lawyerId === lawyerId)) return { refused: "JOINED" };
      if (open.length >= 3) return { refused: "FULL" };
      r.updatedAt = now;
      const claim = { id: `claim-${claims.length + 1}`, requestId, lawyerId, organizationId, claimedAt: now, expiresAt: new Date(now.getTime() + 24 * HOUR_MS), outcome: null, endedAt: null, quotedAt: null };
      claims.push(claim);
      return { claim, joined: open.length + 1 };
    };
    (OrganizationRepo as any).writeAudit = async (data: any) => audits.push(data);
    (SecurityAuditSvc as any).record = async (input: any) => securityAudits.push(input);
    (ClientRequestBriefSvc as any).current = async (id: string) => requests.get(id)?.brief ?? null;
    (socket as any).emitToUser = (userId: string, event: string, payload: unknown) => emitted.push([userId, event, payload]);
  });

  afterEach(() => restore.forEach((r) => r()));

  describe("who can use it", () => {
    it("refuses an account that isn't a lawyer", async () => {
      roles.set("lawyer-me", "USER");
      expect(await errorOf(ClientRequestLawyerSvc.list(me, { view: "inbox", page: 1, limit: 20 }))).to.deep.include({ status: 403 });
    });

    it("refuses a lawyer working outside the UK", async () => {
      const err = await errorOf(ClientRequestLawyerSvc.list({ ...me, tenantCode: "PH" }, { view: "inbox", page: 1, limit: 20 }));
      expect(err).to.deep.include({ status: 403, code: "NOT_UK_TENANT" });
    });

    it("refuses a lawyer who isn't verified yet", async () => {
      profiles.get("lawyer-me")!.verificationStatus = "PENDING";
      const err = await errorOf(ClientRequestLawyerSvc.claim(me, routed("req-1").id));
      expect(err).to.deep.include({ status: 403, code: "LAWYER_NOT_VERIFIED" });
    });
  });

  describe("claim", () => {
    it("asks the lawyer's plan first, and holds nothing when it says no", async () => {
      routed("req-1");
      const asked: string[] = [];
      (AccountLimitsSvc as any).assertCanTakeClientRequest = async (userId: string) => {
        asked.push(userId);
        throw new HttpError("Your plan includes up to 3 client cases a month.", 403, "CLIENT_REQUEST_LIMIT_REACHED");
      };
      expect(await errorOf(ClientRequestLawyerSvc.claim(me, "req-1"))).to.deep.include({ status: 403, code: "CLIENT_REQUEST_LIMIT_REACHED" });
      expect(asked).to.deep.equal(["lawyer-me"]);
      expect(claims).to.have.length(0);
    });

    it("holds the request for 24h and shows it as theirs", async () => {
      routed("req-1");
      const dto = await ClientRequestLawyerSvc.claim(me, "req-1");

      expect(dto.status).to.equal("CLAIMED");
      expect(dto.claim).to.deep.include({ byMe: true, lawyer: { id: "lawyer-me", name: "Name of lawyer-me" } });
      expect(dto.claim!.claimExpiresAt.getTime() - dto.claim!.claimedAt.getTime()).to.equal(24 * HOUR_MS);
      expect(claims[0]).to.deep.include({ lawyerId: "lawyer-me", organizationId: "org-me" });
    });

    it("tells the client a lawyer joined, and keeps the request ROUTED for others", async () => {
      routed("req-1");
      const dto = await ClientRequestLawyerSvc.claim(me, "req-1");

      expect(requests.get("req-1")!.status).to.equal("ROUTED");
      expect(dto).to.deep.include({ lawyersOn: 1, maxLawyers: 1 });
      expect(emitted.filter(([, event]) => event === "client-request:taken")).to.deep.equal([]);
      const updated = emitted.filter(([, event]) => event === "client-request:updated");
      expect(updated.map(([userId]) => userId)).to.deep.equal(["client-req-1"]);
      expect(updated[0]![2]).to.deep.include({ requestId: "req-1", status: "CLAIMED" });
    });

    it("answers 404 to a lawyer the client didn't choose, and holds nothing, audits nothing", async () => {
      routed("req-1", { requestedLawyerId: "lawyer-other" });
      expect(await errorOf(ClientRequestLawyerSvc.claim(me, "req-1"))).to.deep.include({ status: 404 });
      expect(claims).to.have.length(0);
      expect(audits).to.have.length(0);
      expect(emitted).to.deep.equal([]);
    });

    it("refuses a request that wasn't sent to a lawyer by name (one from before), to every lawyer", async () => {
      routed("req-1", { requestedOnly: false, requestedLawyerId: null });
      for (const userId of ["lawyer-me", "lawyer-other"]) {
        expect(await errorOf(ClientRequestLawyerSvc.claim({ ...me, userId }, "req-1"))).to.deep.include({ status: 403, code: "NOT_CHOSEN_LAWYER" });
      }
      expect(claims).to.have.length(0);
    });

    it("records the claim on the client's case and in the security audit log", async () => {
      routed("req-1");
      await ClientRequestLawyerSvc.claim(me, "req-1");

      expect(audits).to.have.length(1);
      expect(audits[0]).to.deep.include({ caseId: "case-req-1", actorId: "lawyer-me", action: "client_request.claimed" });
      expect(securityAudits).to.have.length(1);
      expect(securityAudits[0]).to.deep.include({ action: "client_request.claimed", actorId: "lawyer-me", organizationId: "org-me", caseId: "case-req-1" });
    });

    it("returns the request when a lawyer already on it joins again", async () => {
      routed("req-1");
      await ClientRequestLawyerSvc.claim(me, "req-1");
      const again = await ClientRequestLawyerSvc.claim(me, "req-1");

      expect(again).to.deep.include({ status: "CLAIMED", lawyersOn: 1 });
      expect(claims).to.have.length(1);
      expect(audits).to.have.length(1);
    });

    it("answers INVALID_REQUEST_STATUS, with the status, once the request has ended", async () => {
      routed("req-1", { status: "WITHDRAWN" });
      const err = await errorOf(ClientRequestLawyerSvc.claim(me, "req-1"));
      expect(err).to.deep.include({ status: 409, code: "INVALID_REQUEST_STATUS" });
      expect(err!.details).to.deep.equal({ status: "WITHDRAWN" });
    });

    it("answers INVALID_REQUEST_STATUS once the 48h window is over, before the sweep expires it", async () => {
      routed("req-1", { routingExpiresAt: new Date(Date.now() - 1000) });
      expect(await errorOf(ClientRequestLawyerSvc.claim(me, "req-1"))).to.deep.include({ status: 409, code: "INVALID_REQUEST_STATUS" });
    });

    // #1054: it was checked against them when the client sent it; a change on their side since
    // doesn't take it away.
    it("lets the lawyer the client named accept, even after they stopped taking that type of case", async () => {
      routed("req-1", { case: { caseAreas: ["FAMILY"], ukJurisdiction: "England and Wales" } });
      expect((await ClientRequestLawyerSvc.claim(me, "req-1")).status).to.equal("CLAIMED");
    });

    it("answers 404 for a request sent to another lawyer that this one doesn't match", async () => {
      routed("req-1", { requestedLawyerId: "lawyer-other", case: { caseAreas: ["FAMILY"], ukJurisdiction: "England and Wales" } });
      expect(await errorOf(ClientRequestLawyerSvc.claim(me, "req-1"))).to.deep.include({ status: 404 });
      expect(claims).to.have.length(0);
    });

    it("answers 404 for a request the lawyer passed on", async () => {
      routed("req-1", { excludedLawyerIds: ["lawyer-me"] });
      expect(await errorOf(ClientRequestLawyerSvc.claim(me, "req-1"))).to.deep.include({ status: 404 });
    });

    it("answers 404 for no such request", async () => {
      expect(await errorOf(ClientRequestLawyerSvc.claim(me, "nope"))).to.deep.include({ status: 404 });
    });

    it("says the lawyer is at their capacity limit, rather than not found, and holds nothing", async () => {
      profiles.set("lawyer-me", { ...PROFILE, capacityLimit: 2 });
      openCounts.set("lawyer-me", 2);
      routed("req-1");
      const err = await errorOf(ClientRequestLawyerSvc.claim(me, "req-1"));
      expect(err).to.deep.include({ status: 409, code: "CAPACITY_REACHED" });
      expect(err!.details).to.deep.equal({ capacityLimit: 2 });
      expect(claims).to.have.length(0);
    });

    it("lets a lawyer under their capacity limit claim", async () => {
      profiles.set("lawyer-me", { ...PROFILE, capacityLimit: 2 });
      openCounts.set("lawyer-me", 1);
      routed("req-1");
      const dto = await ClientRequestLawyerSvc.claim(me, "req-1");
      expect(dto.status).to.equal("CLAIMED");
    });
  });

  describe("pass", () => {
    const inboxIds = async (lawyer: LawyerContext) => (await ClientRequestLawyerSvc.list(lawyer, { view: "inbox", page: 1, limit: 20 })).data.map((r) => r.id);

    it("hides the request from that lawyer's inbox and nobody else's", async () => {
      routed("req-1");
      await ClientRequestLawyerSvc.pass(me, "req-1");

      expect(await inboxIds(me)).to.deep.equal([]);
      expect(await inboxIds({ ...me, userId: "lawyer-other" })).to.deep.equal([]);
      expect(requests.get("req-1")!.status).to.equal("ROUTED");
    });

    it("can't be claimed after passing", async () => {
      routed("req-1");
      await ClientRequestLawyerSvc.pass(me, "req-1");
      expect(await errorOf(ClientRequestLawyerSvc.claim(me, "req-1"))).to.deep.include({ status: 404 });
    });

    it("refuses a pass on a request the lawyer holds: that's a release", async () => {
      routed("req-1");
      await ClientRequestLawyerSvc.claim(me, "req-1");
      expect(await errorOf(ClientRequestLawyerSvc.pass(me, "req-1"))).to.deep.include({ status: 409, code: "INVALID_REQUEST_STATUS" });
    });

    it("answers 404 for a request not for them", async () => {
      routed("req-1", { requestedLawyerId: "lawyer-other", case: { caseAreas: ["FAMILY"], ukJurisdiction: "England and Wales" } });
      expect(await errorOf(ClientRequestLawyerSvc.pass(me, "req-1"))).to.deep.include({ status: 404 });
    });

    // #1054: still theirs to answer after a change on their side, so they can turn it down too.
    it("lets the lawyer the client named pass, even after they stopped taking that type of case", async () => {
      routed("req-1", { case: { caseAreas: ["FAMILY"], ukJurisdiction: "England and Wales" } });
      await ClientRequestLawyerSvc.pass(me, "req-1");
      expect(requests.get("req-1")!.excludedLawyerIds).to.deep.equal(["lawyer-me"]);
    });

    describe("the reason given", () => {
      it("keeps the reason and note the lawyer gave", async () => {
        routed("req-1");
        await ClientRequestLawyerSvc.pass(me, "req-1", { reason: "OUT_OF_SCOPE", note: "Tribunal work isn't something I take on." });
        expect(passes).to.deep.equal([{ requestId: "req-1", lawyerId: "lawyer-me", reason: "OUT_OF_SCOPE", note: "Tribunal work isn't something I take on." }]);
      });

      it("trims the note, and keeps a reason given with a blank one", async () => {
        routed("req-1");
        await ClientRequestLawyerSvc.pass(me, "req-1", { reason: "CAPACITY", note: "   " });
        expect(passes).to.deep.equal([{ requestId: "req-1", lawyerId: "lawyer-me", reason: "CAPACITY", note: null }]);
      });

      it("keeps a note given with no reason", async () => {
        routed("req-1");
        await ClientRequestLawyerSvc.pass(me, "req-1", { note: "  Too far away.  " });
        expect(passes).to.deep.equal([{ requestId: "req-1", lawyerId: "lawyer-me", reason: null, note: "Too far away." }]);
      });

      it("still passes with nothing said, and stores nothing", async () => {
        routed("req-1", { requestedOnly: false, requestedLawyerId: null });
        await ClientRequestLawyerSvc.pass(me, "req-1");
        await ClientRequestLawyerSvc.pass({ ...me, userId: "lawyer-other" }, "req-1", { note: " " });
        expect(requests.get("req-1")!.excludedLawyerIds).to.deep.equal(["lawyer-me", "lawyer-other"]);
        expect(passes).to.deep.equal([]);
      });

      it("keeps only the first reason when the lawyer passes twice", async () => {
        routed("req-1");
        await ClientRequestLawyerSvc.pass(me, "req-1", { reason: "CONFLICT" });
        // They're no longer in the inbox, so a second pass is a 404 and changes nothing.
        expect(await errorOf(ClientRequestLawyerSvc.pass(me, "req-1", { reason: "OTHER" }))).to.deep.include({ status: 404 });
        expect(passes.map((p) => p.reason)).to.deep.equal(["CONFLICT"]);
      });

      it("stores nothing when the pass is refused", async () => {
        routed("req-1");
        await ClientRequestLawyerSvc.claim(me, "req-1");
        expect(await errorOf(ClientRequestLawyerSvc.pass(me, "req-1", { reason: "CONFLICT" }))).to.deep.include({ status: 409 });
        expect(passes).to.deep.equal([]);
      });
    });
  });

  describe("a request the client sent to one lawyer by name", () => {
    let ended: string[];
    const other: LawyerContext = { ...me, userId: "lawyer-other" };
    const inboxIds = async (lawyer: LawyerContext) => (await ClientRequestLawyerSvc.list(lawyer, { view: "inbox", page: 1, limit: 20 })).data.map((r) => r.id);

    beforeEach(() => {
      restore.push(stash(ClientRequestNotifySvc, ["endDirect"]));
      ended = [];
      (ClientRequestNotifySvc as any).endDirect = async (id: string) => (ended.push(id), true);
      routed("req-1", { requestedOnly: true, requestedLawyerId: "lawyer-me", routingExpiresAt: new Date(Date.now() + 23 * HOUR_MS) });
    });

    it("is in that lawyer's inbox only, as asked for them, with one place", async () => {
      expect(await inboxIds(me)).to.deep.equal(["req-1"]);
      expect(await inboxIds(other)).to.deep.equal([]);
      const [dto] = (await ClientRequestLawyerSvc.list(me, { view: "inbox", page: 1, limit: 20 })).data;
      expect(dto).to.deep.include({ askedForYou: true, onlyForYou: true, maxLawyers: 1 });
    });

    it("can be taken up by that lawyer, and nobody else", async () => {
      expect(await errorOf(ClientRequestLawyerSvc.claim(other, "req-1"))).to.deep.include({ status: 404 });
      expect((await ClientRequestLawyerSvc.claim(me, "req-1")).status).to.equal("CLAIMED");
    });

    it("ends, and goes to nobody else, when that lawyer passes", async () => {
      await ClientRequestLawyerSvc.pass(me, "req-1");
      expect(requests.get("req-1")!.excludedLawyerIds).to.deep.equal(["lawyer-me"]);
      expect(ended).to.deep.equal(["req-1"]);
    });

    it("doesn't open a request to everyone when someone else passes on an open one", async () => {
      routed("req-2", { requestedOnly: false, requestedLawyerId: null });
      await ClientRequestLawyerSvc.pass(me, "req-2");
      expect(ended).to.deep.equal([]);
    });
  });

  describe("list", () => {
    const view = (v: "inbox" | "mine" | "history", lawyer = me, page = 1, limit = 20) => ClientRequestLawyerSvc.list(lawyer, { view: v, page, limit });

    it("inbox: routed to them, newest first, unclaimed, with a brief, inside the 48h", async () => {
      routed("older", { routedAt: new Date(Date.now() - 3 * HOUR_MS) });
      routed("newer");
      routed("for-someone-else", { requestedLawyerId: "lawyer-other" });
      routed("no-brief-yet", { brief: null });
      routed("window-over", { routingExpiresAt: new Date(Date.now() - 1000) });
      routed("claimed", { status: "CLAIMED" });

      const inbox = await view("inbox");
      expect(inbox.data.map((r) => r.id)).to.deep.equal(["newer", "older"]);
      expect(inbox.total).to.equal(2);
      expect(inbox.data[0]).to.deep.include({ status: "ROUTED", claim: null, brief: BRIEF });
    });

    it("inbox: pages through what's routed to them", async () => {
      for (let i = 0; i < 3; i++) routed(`req-${i}`, { routedAt: new Date(Date.now() - i * HOUR_MS) });
      const second = await view("inbox", me, 2, 2);
      expect(second).to.deep.include({ total: 3 });
      expect(second.data.map((r) => r.id)).to.deep.equal(["req-2"]);
    });

    // #1054: pausing stops new requests; one the client already sent them stays theirs to answer.
    it("inbox: keeps a request sent to them by name after they pause", async () => {
      routed("req-1");
      profiles.get("lawyer-me")!.acceptingRequests = false;
      expect((await view("inbox")).data.map((r) => r.id)).to.deep.equal(["req-1"]);
      expect((await ClientRequestLawyerSvc.get(me, "req-1")).id).to.equal("req-1");
    });

    it("inbox: keeps it after they change their practice areas or jurisdictions", async () => {
      routed("req-1");
      Object.assign(profiles.get("lawyer-me")!, { practiceAreas: [], qualifiedJurisdictions: ["Scotland"] });
      expect((await view("inbox")).data.map((r) => r.id)).to.deep.equal(["req-1"]);
    });

    it("inbox: keeps it while they're at their capacity limit", async () => {
      profiles.set("lawyer-me", { ...PROFILE, capacityLimit: 1 });
      openCounts.set("lawyer-me", 1);
      routed("req-1");
      expect((await view("inbox")).data.map((r) => r.id)).to.deep.equal(["req-1"]);
    });

    it("inbox: leaves out a request from another site's client", async () => {
      routed("req-1", { client: { tenant: { code: "KR" } } });
      expect((await view("inbox")).data).to.deep.equal([]);
    });

    it("mine: the request they hold; history: the hold that lapsed", async () => {
      routed("held");
      routed("lapsed");
      await ClientRequestLawyerSvc.claim(me, "held");
      await ClientRequestLawyerSvc.claim(me, "lapsed");
      Object.assign(claims.find((c) => c.requestId === "lapsed"), { outcome: "LAPSED", endedAt: new Date() });
      Object.assign(requests.get("lapsed"), { status: "ROUTED", excludedLawyerIds: ["lawyer-me"] });

      const mine = await view("mine");
      expect(mine.data.map((r) => r.id)).to.deep.equal(["held"]);
      expect(mine.data[0]!.claim).to.deep.include({ byMe: true });
      expect((await view("history")).data.map((r) => r.id)).to.deep.equal(["lapsed"]);
      expect((await view("inbox")).data).to.deep.equal([]);
    });
  });

  describe("get", () => {
    it("shows a routed request they match, with its current brief", async () => {
      routed("req-1");
      const dto = await ClientRequestLawyerSvc.get(me, "req-1");
      expect(dto).to.deep.include({ id: "req-1", status: "ROUTED", brief: BRIEF, claim: null });
    });

    it("shows a request they hold", async () => {
      routed("req-1");
      await ClientRequestLawyerSvc.claim(me, "req-1");
      expect((await ClientRequestLawyerSvc.get(me, "req-1")).status).to.equal("CLAIMED");
    });

    it("answers 404 for a request they passed on", async () => {
      routed("req-1", { excludedLawyerIds: ["lawyer-me"] });
      expect(await errorOf(ClientRequestLawyerSvc.get(me, "req-1"))).to.deep.include({ status: 404 });
    });
  });
});

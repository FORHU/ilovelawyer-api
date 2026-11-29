/** The one-off job that withdraws every DRAFT or SENT quote at the quotation-removal release
 * (QuotationRemovalSvc, scripts/withdraw-open-quotations.ts). Real database, its own users, cases and
 * requests (removed after). Mail is captured in memory (a sink): nothing is sent, no Stripe.
 * Checks: dry run writes nothing; apply withdraws only DRAFT and SENT and tells each side once; a second
 * run changes nothing; a stop halfway is safe to re-run; no money table changes by a byte. */
import crypto from "crypto";
import { execFile } from "child_process";
import path from "path";
import { expect } from "chai";
import { describe, it, before, after, beforeEach, afterEach } from "mocha";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import { givePracticeArea } from "./support/practice-area-fixture";
import loginToken from "../src/utils/loginToken";
import ClientRequestSweepQueue from "../src/queues/client-request-sweep.queue";
import QuotationRemovalSvc from "../src/services/quotation-removal.service";
import { databaseTarget } from "../src/utils/database-host";
import QuotationRemovalRepo, { NOTICE_ACTION, WITHDRAWN_ACTION, stateOf } from "../src/repositories/quotation-removal.repository";
import * as mailerModule from "../src/utils/mailer";

const HOUR_MS = 60 * 60 * 1000;
const ID = () => crypto.randomUUID();

/** A fingerprint of every row of the tables that hold money or its records. */
async function moneyChecksum() {
  const tables = ["QuotationPayment", "QuotationRefund", "Earning", "Wallet", "WalletLedgerEntry", "Withdrawal", "LawyerExit", "PayoutSettings"];
  const sums: Record<string, string> = {};
  for (const t of tables) {
    const key = t === "PayoutSettings" ? 'x."tenantId"' : "x.id";
    const rows = await prisma.$queryRawUnsafe<{ sum: string | null; n: bigint }[]>(`SELECT md5(string_agg(x::text, '|' ORDER BY ${key}::text)) AS sum, count(*) AS n FROM "${t}" x`);
    sums[t] = `${rows[0]!.n}:${rows[0]!.sum}`;
  }
  // The quotes that are not open: the paid and accepted ones a removal must leave alone.
  const closed = await prisma.$queryRawUnsafe<{ sum: string | null; n: bigint }[]>(`SELECT md5(string_agg(x::text, '|' ORDER BY x.id)) AS sum, count(*) AS n FROM "Quotation" x WHERE x.status NOT IN ('DRAFT','SENT','WITHDRAWN')`);
  sums.Quotation = `${closed[0]!.n}:${closed[0]!.sum}`;
  return sums;
}

describe("the quotation removal job (withdraw every DRAFT and SENT quote)", function () {
  this.timeout(60_000);
  const uk = { client: ID(), lawA: ID(), lawB: ID(), lawC: ID(), lawD: ID(), lawE: ID(), lawF: ID(), orgA: ID() };
  const kr = { client: ID(), law: ID() };
  const ph = { client: ID(), law: ID() };
  const created = { cases: [] as string[], requests: [] as string[] };
  const walletOwner = ID();
  let emails: { to: string; subject: string; text?: string; html?: string }[];
  const realSend = mailerModule.sendEmail;

  const auth = (id: string) => ({ Authorization: `Bearer ${loginToken(id, false).accessToken}` });
  const asLawyer = (id: string, org: string) => ({ ...auth(id), "X-Organization-Id": org });

  /** A case, a ROUTED request on it (to one lawyer by name unless `broadcast`), the lawyer's claim and quote. */
  async function seed(opts: { clientId: string; lawyerId: string; status?: "DRAFT" | "SENT" | "ACCEPTED" | "PAID" | "EXPIRED" | "WITHDRAWN"; broadcast?: boolean; requestStatus?: "ROUTED" | "CONFIRMED" | "ENGAGED" | "EXPIRED"; claimExpiresAt?: Date; tenantArea?: "UK" | "KR" }) {
    const status = opts.status ?? "SENT";
    const requestStatus = opts.requestStatus ?? (status === "ACCEPTED" ? "CONFIRMED" : status === "PAID" ? "ENGAGED" : "ROUTED");
    const caseId = ID();
    await prisma.case.create({ data: { id: caseId, userId: opts.clientId, caseName: "Case", caseAreas: ["EMPLOYMENT"], ukJurisdiction: "England and Wales" } });
    const now = Date.now();
    const req = await prisma.clientRequest.create({
      data: {
        caseId,
        clientId: opts.clientId,
        consentVersion: "test",
        consentAcceptedAt: new Date(),
        status: requestStatus,
        routedAt: new Date(now - 30 * HOUR_MS),
        routingExpiresAt: new Date(now - 6 * HOUR_MS),
        requestedLawyerId: opts.broadcast ? null : opts.lawyerId,
        requestedOnly: !opts.broadcast,
        pickByAt: status === "SENT" ? new Date(now + 7 * 24 * HOUR_MS) : null,
        engagedAt: requestStatus === "ENGAGED" ? new Date() : null,
        brief: { summary: "x", caseAreas: ["Employment"], ukJurisdiction: "England and Wales", urgency: "SOON" },
        briefGeneratedAt: new Date(),
      },
    });
    const sent = status !== "DRAFT";
    const claim = await prisma.clientRequestClaim.create({
      data: {
        requestId: req.id,
        lawyerId: opts.lawyerId,
        claimedAt: new Date(now - 5 * HOUR_MS),
        expiresAt: opts.claimExpiresAt ?? new Date(now + 19 * HOUR_MS),
        outcome: requestStatus === "ENGAGED" ? "ENGAGED" : null,
        ...(sent && status !== "EXPIRED" && status !== "WITHDRAWN" ? { quotedAt: new Date(now - 4 * HOUR_MS), quoteType: "FIXED_FEE" as const, quoteAmountMinor: 75000, quoteCurrency: "GBP", quoteMessage: "Fixed fee." } : {}),
      },
    });
    const quotation = await prisma.quotation.create({
      data: {
        claimId: claim.id,
        requestId: req.id,
        lawyerId: opts.lawyerId,
        type: "FIXED_FEE",
        serviceFeeMinor: 75000,
        platformFeeBps: 0,
        platformFeeMinor: 0,
        totalAmountMinor: 75000,
        acceptedAmountMinor: status === "ACCEPTED" || status === "PAID" ? 75000 : null,
        message: "Fixed fee.",
        expiresAt: new Date(now + 7 * 24 * HOUR_MS),
        status,
        sentAt: sent ? new Date(now - 4 * HOUR_MS) : null,
        acceptedAt: status === "ACCEPTED" || status === "PAID" ? new Date() : null,
        paidAt: status === "PAID" ? new Date() : null,
      },
    });
    created.cases.push(caseId);
    created.requests.push(req.id);
    return { caseId, requestId: req.id, claimId: claim.id, quotationId: quotation.id };
  }

  /** Money rows for a paid quote, and a pending one: what the job must never touch. */
  async function seedMoney(paid: { requestId: string; quotationId: string; clientId: string; lawyerId: string }, pending: { requestId: string; quotationId: string; clientId: string }) {
    const wallet = await prisma.wallet.upsert({ where: { ownerType_ownerId: { ownerType: "USER", ownerId: walletOwner } }, update: {}, create: { ownerType: "USER", ownerId: walletOwner } });
    const payment = await prisma.quotationPayment.create({
      data: { quotationId: paid.quotationId, requestId: paid.requestId, clientId: paid.clientId, amountMinor: 75000, serviceFeeMinor: 75000, platformFeeMinor: 0, currency: "GBP", provider: "DUMMY", attempt: 1, status: "PARTIALLY_REFUNDED", refundedMinor: 1000, succeededAt: new Date() },
    });
    await prisma.quotationRefund.create({ data: { paymentId: payment.id, amountMinor: 1000, serviceFeeMinor: 1000, platformFeeMinor: 0, reason: "test", status: "SUCCEEDED" } });
    await prisma.earning.create({ data: { paymentId: payment.id, walletId: wallet.id, quotationId: paid.quotationId, requestId: paid.requestId, lawyerId: paid.lawyerId, grossMinor: 75000, platformFeeMinor: 0, netMinor: 75000, currency: "GBP" } });
    await prisma.walletLedgerEntry.create({ data: { walletId: wallet.id, bucket: "PENDING", kind: "EARNING", amountMinor: 75000, currency: "GBP", idempotencyKey: `removal-test-${ID()}` } });
    await prisma.withdrawal.create({ data: { walletId: wallet.id, requestedById: paid.lawyerId, amountMinor: 100, currency: "GBP", idempotencyKey: `removal-test-${ID()}`, status: "REQUESTED" } });
    await prisma.quotationPayment.create({
      data: { quotationId: pending.quotationId, requestId: pending.requestId, clientId: pending.clientId, amountMinor: 75000, serviceFeeMinor: 75000, platformFeeMinor: 0, currency: "GBP", provider: "DUMMY", attempt: 1, status: "PENDING" },
    });
  }

  before(async () => {
    const tenants: Record<string, string> = {};
    for (const [code, name] of [["UK", "United Kingdom"], ["KR", "Korea"], ["PH", "Philippines"]] as const) {
      tenants[code] = (await prisma.tenant.upsert({ where: { code }, update: {}, create: { code, name } })).id;
    }
    const user = (id: string, role: "LAWYER" | "USER", tenant: string, name: string) => ({ id, email: `removal-${id}@example.com`, username: `removal-${id}`, name, role, tenantId: tenants[tenant]! });
    await prisma.user.createMany({
      data: [
        user(uk.client, "USER", "UK", "Clara Client"),
        user(uk.lawA, "LAWYER", "UK", "Lena Lawyer"),
        user(uk.lawB, "LAWYER", "UK", "Lars Lawyer"),
        user(uk.lawC, "LAWYER", "UK", "Lia Lawyer"),
        user(uk.lawD, "LAWYER", "UK", "Lou Lawyer"),
        user(uk.lawE, "LAWYER", "UK", "Lee Lawyer"),
        user(uk.lawF, "LAWYER", "UK", "Liv Lawyer"),
        user(kr.client, "USER", "KR", "Kim Client"),
        user(kr.law, "LAWYER", "KR", "Park Lawyer"),
        user(ph.client, "USER", "PH", "Pia Client"),
        user(ph.law, "LAWYER", "PH", "Pat Lawyer"),
      ],
    });
    // Lawyer A is the one who approves afterwards: an organization, a verified profile, a practice area.
    await prisma.organization.create({ data: { id: uk.orgA, name: "Lena Law LLP", slug: `removal-${uk.orgA}`, tenantId: tenants.UK!, createdById: uk.lawA, members: { create: { userId: uk.lawA, role: "OWNER", status: "ACCEPTED" } } } });
    await prisma.lawyerClientProfile.create({ data: { userId: uk.lawA, languages: ["English"], acceptingRequests: true, verificationStatus: "VERIFIED", verifiedAt: new Date("2026-10-01T00:00:00Z"), bio: "Employment law." } });
    await givePracticeArea([uk.lawA]);
    await prisma.lawyerUkRegistration.create({ data: { userId: uk.lawA, regulator: "SRA", qualifiedJurisdictions: ["England and Wales"], registrationNumber: "123456" } });
  });

  async function cleanup() {
    const caseIds = created.cases.splice(0);
    created.requests.splice(0);
    const requestIds = (await prisma.clientRequest.findMany({ where: { caseId: { in: caseIds } }, select: { id: true } })).map((r) => r.id);
    const payments = await prisma.quotationPayment.findMany({ where: { requestId: { in: requestIds } }, select: { id: true } });
    const wallets = await prisma.wallet.findMany({ where: { ownerType: "USER", ownerId: walletOwner }, select: { id: true } });
    const walletIds = wallets.map((w) => w.id);
    await prisma.walletLedgerEntry.deleteMany({ where: { walletId: { in: walletIds } } });
    await prisma.earning.deleteMany({ where: { walletId: { in: walletIds } } });
    await prisma.withdrawal.deleteMany({ where: { walletId: { in: walletIds } } });
    await prisma.wallet.deleteMany({ where: { id: { in: walletIds } } });
    await prisma.quotationRefund.deleteMany({ where: { paymentId: { in: payments.map((p) => p.id) } } });
    await prisma.quotationPayment.deleteMany({ where: { requestId: { in: requestIds } } });
    await prisma.case.deleteMany({ where: { copiedFromCaseId: { in: caseIds } } });
    await prisma.quotation.deleteMany({ where: { requestId: { in: requestIds } } });
    await prisma.clientRequest.deleteMany({ where: { id: { in: requestIds } } });
    await prisma.notification.deleteMany({ where: { userId: { in: [uk.client, uk.lawA, uk.lawB, uk.lawC, uk.lawD, uk.lawE, uk.lawF, kr.client, kr.law, ph.client, ph.law] } } });
    await prisma.auditEvent.deleteMany({ where: { caseId: { in: caseIds } } });
    await prisma.case.deleteMany({ where: { id: { in: caseIds } } });
  }

  beforeEach(async () => {
    await cleanup();
    emails = [];
    (mailerModule as any).sendEmail = async (m: any) => {
      emails.push(m);
      return "sink";
    };
  });
  afterEach(() => {
    (mailerModule as any).sendEmail = realSend;
  });

  after(async () => {
    await cleanup();
    await prisma.lawyerUkRegistration.deleteMany({ where: { userId: uk.lawA } });
    await prisma.lawyerClientProfile.deleteMany({ where: { userId: uk.lawA } });
    await prisma.organizationMember.deleteMany({ where: { userId: uk.lawA } });
    await prisma.organization.deleteMany({ where: { id: uk.orgA } });
    await prisma.user.deleteMany({ where: { id: { in: [uk.client, uk.lawA, uk.lawB, uk.lawC, uk.lawD, uk.lawE, uk.lawF, kr.client, kr.law, ph.client, ph.law] } } });
  });

  /** One quote in each state, plus the money rows a paid and a pending quote leave. */
  async function seedEverything() {
    const s = {
      draftDirect: await seed({ clientId: uk.client, lawyerId: uk.lawA, status: "DRAFT" }),
      sentDirect: await seed({ clientId: uk.client, lawyerId: uk.lawB, status: "SENT" }),
      sentBroadcast: await seed({ clientId: uk.client, lawyerId: uk.lawC, status: "SENT", broadcast: true }),
      accepted: await seed({ clientId: uk.client, lawyerId: uk.lawD, status: "ACCEPTED" }),
      paid: await seed({ clientId: uk.client, lawyerId: uk.lawE, status: "PAID" }),
      expired: await seed({ clientId: uk.client, lawyerId: uk.lawF, status: "EXPIRED", requestStatus: "EXPIRED" }),
      krSent: await seed({ clientId: kr.client, lawyerId: kr.law, status: "SENT" }),
      phSent: await seed({ clientId: ph.client, lawyerId: ph.law, status: "SENT", broadcast: true }),
    };
    await seedMoney({ requestId: s.paid.requestId, quotationId: s.paid.quotationId, clientId: uk.client, lawyerId: uk.lawE }, { requestId: s.accepted.requestId, quotationId: s.accepted.quotationId, clientId: uk.client });
    return s;
  }

  const OPEN = 5; // draftDirect, sentDirect, sentBroadcast, krSent, phSent
  const statusOf = async (quotationId: string) => (await prisma.quotation.findUniqueOrThrow({ where: { id: quotationId } })).status;
  const noticeRows = () => prisma.auditEvent.findMany({ where: { action: NOTICE_ACTION } });

  it("a dry run (the default) counts and lists ids, and writes nothing", async () => {
    const s = await seedEverything();
    const before = { money: await moneyChecksum(), audit: await prisma.auditEvent.count(), notes: await prisma.notification.count(), q: await prisma.quotation.findMany({ orderBy: { id: "asc" } }), c: await prisma.clientRequestClaim.findMany({ orderBy: { id: "asc" } }) };

    const report = await QuotationRemovalSvc.run();

    expect(report.apply).to.equal(false);
    expect(report.found).to.equal(OPEN);
    expect(report.groups).to.deep.equal({ "UK DRAFT direct": 1, "UK SENT direct": 1, "UK SENT broadcast": 1, "KR SENT direct": 1, "PH SENT broadcast": 1 });
    expect(report.quotes.map((q) => q.quotationId).sort()).to.deep.equal([s.draftDirect, s.sentDirect, s.sentBroadcast, s.krSent, s.phSent].map((x) => x.quotationId).sort());
    expect(report.notices.wouldSend).to.equal(OPEN * 2);
    expect(report.withdrawn).to.equal(0);
    // Ids only: no name or email anywhere in what it prints.
    expect(JSON.stringify(report)).to.not.match(/@example\.com|Clara|Lena|Kim|Park/);
    // Nothing written, nothing sent.
    expect(emails).to.have.length(0);
    expect(await moneyChecksum()).to.deep.equal(before.money);
    expect(await prisma.auditEvent.count()).to.equal(before.audit);
    expect(await prisma.notification.count()).to.equal(before.notes);
    expect(await prisma.quotation.findMany({ orderBy: { id: "asc" } })).to.deep.equal(before.q);
    expect(await prisma.clientRequestClaim.findMany({ orderBy: { id: "asc" } })).to.deep.equal(before.c);
  });

  it("apply withdraws only DRAFT and SENT, leaves the money alone, and tells each side once", async () => {
    const s = await seedEverything();
    const money = await moneyChecksum();
    const accepted = await prisma.quotation.findUniqueOrThrow({ where: { id: s.accepted.quotationId } });

    const report = await QuotationRemovalSvc.run({ apply: true });

    expect(report.withdrawn).to.equal(OPEN);
    expect(report.movedOn).to.equal(0);
    for (const q of [s.draftDirect, s.sentDirect, s.sentBroadcast, s.krSent, s.phSent]) expect(await statusOf(q.quotationId)).to.equal("WITHDRAWN");
    expect(await statusOf(s.accepted.quotationId)).to.equal("ACCEPTED");
    expect(await statusOf(s.paid.quotationId)).to.equal("PAID");
    expect(await statusOf(s.expired.quotationId)).to.equal("EXPIRED");
    expect(await prisma.quotation.findUniqueOrThrow({ where: { id: s.accepted.quotationId } })).to.deep.equal(accepted);
    // No paid or pending money row changed by a byte.
    expect(await moneyChecksum()).to.deep.equal(money);

    // Direct: the claim stays open for the lawyer to approve, with a hold of at least 24h; the quote's mark on it is gone.
    for (const q of [s.draftDirect, s.sentDirect, s.krSent]) {
      const claim = await prisma.clientRequestClaim.findUniqueOrThrow({ where: { id: q.claimId } });
      const req = await prisma.clientRequest.findUniqueOrThrow({ where: { id: q.requestId } });
      expect(claim.outcome).to.equal(null);
      expect(claim.quotedAt).to.equal(null);
      expect(claim.quoteAmountMinor).to.equal(null);
      expect(claim.expiresAt.getTime()).to.be.greaterThan(Date.now() + 23 * HOUR_MS);
      expect(req.status).to.equal("ROUTED");
      expect(req.requestedOnly).to.equal(true);
      expect(req.pickByAt).to.equal(null);
    }
    // Broadcast: the claim is released and the request goes back to a window nobody can join.
    for (const q of [s.sentBroadcast, s.phSent]) {
      const claim = await prisma.clientRequestClaim.findUniqueOrThrow({ where: { id: q.claimId } });
      const req = await prisma.clientRequest.findUniqueOrThrow({ where: { id: q.requestId } });
      expect(claim.outcome).to.equal("RELEASED");
      expect(req.status).to.equal("ROUTED");
      expect(req.requestedOnly).to.equal(false);
      expect(req.pickByAt).to.equal(null);
    }
    // The untouched requests are untouched.
    expect((await prisma.clientRequest.findUniqueOrThrow({ where: { id: s.accepted.requestId } })).status).to.equal("CONFIRMED");
    expect((await prisma.clientRequest.findUniqueOrThrow({ where: { id: s.paid.requestId } })).status).to.equal("ENGAGED");

    // One audit row per withdrawal, with the reason, in the case feed.
    const audits = await prisma.auditEvent.findMany({ where: { action: WITHDRAWN_ACTION } });
    expect(audits).to.have.length(OPEN);
    expect(audits.every((a) => (a.payload as any).reason === "QUOTATIONS_REMOVED")).to.equal(true);

    // Two notices per quote, once each: an email and a bell.
    expect(report.notices.sent).to.equal(OPEN * 2);
    expect(emails).to.have.length(OPEN * 2);
    for (const q of [s.draftDirect, s.sentDirect, s.sentBroadcast, s.krSent, s.phSent]) {
      const rows = (await noticeRows()).filter((r) => (r.payload as any).quotationId === q.quotationId);
      expect(rows.map((r) => `${(r.payload as any).party}:${(r.payload as any).state}`).sort()).to.deep.equal(["CLIENT:CLAIMED", "CLIENT:SENT", "LAWYER:CLAIMED", "LAWYER:SENT"]);
    }
    // The lawyer who can still approve is told until when; the other is told there is nothing to do.
    const toLawyerA = emails.find((m) => m.to === `removal-${uk.lawA}@example.com`)!;
    expect(toLawyerA.text).to.include("you can still approve the case until");
    expect(toLawyerA.text).to.include(`#${s.draftDirect.requestId.slice(0, 8)}`);
    expect(toLawyerA.html).to.be.a("string");
    const toLawyerC = emails.find((m) => m.to === `removal-${uk.lawC}@example.com`)!;
    expect(toLawyerC.text).to.include("nothing more for you to do");
    // No name, no money amount in a notice (a reference only).
    for (const m of emails) expect(`${m.subject} ${m.text}`).to.not.match(/Clara|Lena|Lars|Lia |£/);
    // KR is Korean and text only.
    const toKrClient = emails.find((m) => m.to === `removal-${kr.client}@example.com`)!;
    expect(toKrClient.text).to.match(/[가-힣]/);
    expect(toKrClient.html).to.equal(undefined);
    // PH is English. Bells exist for both sides.
    expect(emails.find((m) => m.to === `removal-${ph.client}@example.com`)!.text).to.match(/ilovelawyer no longer uses quotes/);
    expect(await prisma.notification.count({ where: { userId: { in: [uk.client, uk.lawA, uk.lawB, uk.lawC, kr.client, kr.law, ph.client, ph.law] } } })).to.equal(OPEN * 2);
  });

  it("apply again changes nothing and sends nothing", async () => {
    await seedEverything();
    await QuotationRemovalSvc.run({ apply: true });
    emails.length = 0;
    const snapshot = { money: await moneyChecksum(), audit: await prisma.auditEvent.count(), notes: await prisma.notification.count(), q: await prisma.quotation.findMany({ orderBy: { id: "asc" } }), c: await prisma.clientRequestClaim.findMany({ orderBy: { id: "asc" } }), r: await prisma.clientRequest.findMany({ orderBy: { id: "asc" } }) };

    const again = await QuotationRemovalSvc.run({ apply: true });

    expect(again.found).to.equal(0);
    expect(again.withdrawn).to.equal(0);
    expect(again.notices.sent).to.equal(0);
    expect(again.notices.alreadySent).to.equal(OPEN * 2);
    expect(emails).to.have.length(0);
    expect(await moneyChecksum()).to.deep.equal(snapshot.money);
    expect(await prisma.auditEvent.count()).to.equal(snapshot.audit);
    expect(await prisma.notification.count()).to.equal(snapshot.notes);
    expect(await prisma.quotation.findMany({ orderBy: { id: "asc" } })).to.deep.equal(snapshot.q);
    expect(await prisma.clientRequestClaim.findMany({ orderBy: { id: "asc" } })).to.deep.equal(snapshot.c);
    expect(await prisma.clientRequest.findMany({ orderBy: { id: "asc" } })).to.deep.equal(snapshot.r);
    // A dry run after it finds nothing to do either.
    const dry = await QuotationRemovalSvc.run();
    expect(dry.found).to.equal(0);
    expect(dry.notices.wouldSend).to.equal(0);
  });

  it("the lawyer of a direct request can approve after the job; an unanswered one expires through the sweep", async () => {
    const s = await seedEverything();
    await QuotationRemovalSvc.run({ apply: true });
    // The lawyer holds their claim already, so Approve is one tap.
    const res = await request(app).post(`/api/client-requests/${s.draftDirect.requestId}/approve`).set(asLawyer(uk.lawA, uk.orgA)).send({ noConflict: true });
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(res.body.status).to.equal("ENGAGED");
    expect(await prisma.quotationPayment.count({ where: { requestId: s.draftDirect.requestId } })).to.equal(0);
    expect(await prisma.earning.count({ where: { requestId: s.draftDirect.requestId } })).to.equal(0);

    // Lawyer B does nothing: the sweep ends the hold a day later, and the request expires, the client told.
    emails.length = 0;
    await ClientRequestSweepQueue.tick(new Date(Date.now() + 50 * HOUR_MS));
    expect((await prisma.clientRequestClaim.findUniqueOrThrow({ where: { id: s.sentDirect.claimId } })).outcome).to.equal("LAPSED");
    expect((await prisma.clientRequest.findUniqueOrThrow({ where: { id: s.sentDirect.requestId } })).status).to.equal("EXPIRED");
    expect(emails.some((m) => m.to === `removal-${uk.client}@example.com`)).to.equal(true);
    // The broadcast one also closes (nobody can join it); the paid and accepted requests are not touched by the sweep here.
    expect((await prisma.clientRequest.findUniqueOrThrow({ where: { id: s.sentBroadcast.requestId } })).status).to.equal("EXPIRED");
    expect((await prisma.clientRequest.findUniqueOrThrow({ where: { id: s.paid.requestId } })).status).to.equal("ENGAGED");
    expect(await statusOf(s.paid.quotationId)).to.equal("PAID");
  });

  it("a request that is not ROUTED, or a quote that moved on, is left as it was and reported", async () => {
    const odd = await seed({ clientId: uk.client, lawyerId: uk.lawB, status: "SENT", requestStatus: "EXPIRED" });
    const report = await QuotationRemovalSvc.run({ apply: true });
    expect(report.found).to.equal(1);
    expect(report.withdrawn).to.equal(0);
    expect(report.movedOn).to.equal(1);
    expect(await statusOf(odd.quotationId)).to.equal("SENT");
    expect(emails).to.have.length(0);
  });

  it("a run killed between two quotes leaves each quote done or untouched, and a re-run finishes with nothing doubled", async () => {
    const s = await seedEverything();
    const money = await moneyChecksum();
    const realWithdraw = QuotationRemovalRepo.withdraw;
    let calls = 0;
    (QuotationRemovalRepo as any).withdraw = async (...args: Parameters<typeof realWithdraw>) => {
      if (++calls === 3) throw new Error("killed");
      return realWithdraw.apply(QuotationRemovalRepo, args);
    };
    try {
      await QuotationRemovalSvc.run({ apply: true });
      expect.fail("the run should have been killed");
    } catch (err) {
      expect((err as Error).message).to.equal("killed");
    } finally {
      (QuotationRemovalRepo as any).withdraw = realWithdraw;
    }
    const mid = await prisma.quotation.count({ where: { id: { in: [s.draftDirect, s.sentDirect, s.sentBroadcast, s.krSent, s.phSent].map((q) => q.quotationId) }, status: "WITHDRAWN" } });
    expect(mid).to.equal(2);
    expect(emails).to.have.length(0);

    const report = await QuotationRemovalSvc.run({ apply: true });
    expect(report.withdrawn).to.equal(OPEN - 2);
    expect(report.notices.sent).to.equal(OPEN * 2);
    expect(emails).to.have.length(OPEN * 2);
    expect(new Set(emails.map((m) => `${m.to}|${m.text}`)).size).to.equal(OPEN * 2);
    expect(await prisma.auditEvent.count({ where: { action: WITHDRAWN_ACTION } })).to.equal(OPEN);
    expect(await moneyChecksum()).to.deep.equal(money);
  });

  it("a run that dies after sending but before saying so never sends that notice again, and says so", async () => {
    await seed({ clientId: uk.client, lawyerId: uk.lawB, status: "SENT" });
    const realRecord = QuotationRemovalRepo.recordNotice;
    (QuotationRemovalRepo as any).recordNotice = async () => {
      throw new Error("killed after the send");
    };
    try {
      await QuotationRemovalSvc.run({ apply: true });
      expect.fail("should have been killed");
    } catch (err) {
      expect((err as Error).message).to.equal("killed after the send");
    } finally {
      (QuotationRemovalRepo as any).recordNotice = realRecord;
    }
    expect(emails).to.have.length(1);

    const report = await QuotationRemovalSvc.run({ apply: true });
    // The lawyer's notice was claimed and went; it is not sent again. The client's was never claimed: it goes now.
    expect(report.notices.unconfirmed).to.equal(1);
    expect(report.notices.sent).to.equal(1);
    expect(emails).to.have.length(2);
    expect(new Set(emails.map((m) => m.to)).size).to.equal(2);
    expect(await QuotationRemovalSvc.run({ apply: true })).to.deep.include({ withdrawn: 0 });
    expect(emails).to.have.length(2);
  });

  it("a notice whose send failed is tried again once, and only that one", async () => {
    await seed({ clientId: uk.client, lawyerId: uk.lawB, status: "SENT" });
    let n = 0;
    (mailerModule as any).sendEmail = async (m: any) => {
      if (++n === 1) throw new Error("smtp down");
      emails.push(m);
      return "sink";
    };
    const first = await QuotationRemovalSvc.run({ apply: true });
    expect(first.notices).to.deep.include({ sent: 1, failed: 1 });
    expect(emails).to.have.length(1);

    const second = await QuotationRemovalSvc.run({ apply: true });
    expect(second.notices).to.deep.include({ sent: 1, failed: 0, alreadySent: 1 });
    expect(emails).to.have.length(2);
    expect(new Set(emails.map((m) => m.to)).size).to.equal(2);
    expect((await QuotationRemovalSvc.run({ apply: true })).notices.sent).to.equal(0);
    expect(emails).to.have.length(2);
  });

  it("two runs at the same moment withdraw each quote once and send each notice once", async () => {
    await seedEverything();
    const [a, b] = await Promise.all([QuotationRemovalSvc.run({ apply: true }), QuotationRemovalSvc.run({ apply: true })]);
    expect(a.withdrawn + b.withdrawn).to.equal(OPEN);
    expect(a.notices.sent + b.notices.sent).to.equal(OPEN * 2);
    expect(emails).to.have.length(OPEN * 2);
    expect(new Set(emails.map((m) => `${m.to}|${m.text}`)).size).to.equal(OPEN * 2);
    expect(await prisma.auditEvent.count({ where: { action: WITHDRAWN_ACTION } })).to.equal(OPEN);
  });

  it("notice state reads the same whatever order its rows were written in", () => {
    expect(stateOf([])).to.equal(undefined);
    expect(stateOf(["CLAIMED"])).to.equal("CLAIMED");
    expect(stateOf(["SENT", "CLAIMED"])).to.equal("SENT");
    expect(stateOf(["FAILED", "CLAIMED"])).to.equal("FAILED");
    expect(stateOf(["CLAIMED", "FAILED", "CLAIMED"])).to.equal("CLAIMED");
    expect(stateOf(["CLAIMED", "FAILED", "CLAIMED", "SENT"])).to.equal("SENT");
  });

  it("a direct quote whose claim has already ended tells the lawyer there is nothing more to do, never 'until .'", async () => {
    const q = await seed({ clientId: uk.client, lawyerId: uk.lawB, status: "SENT" });
    const base = { quotationId: q.quotationId, requestId: q.requestId, claimId: q.claimId, caseId: q.caseId, lawyerId: uk.lawB, clientId: uk.client, kind: "direct" as const };
    const deliver = (w: object, party: "LAWYER" | "CLIENT") => (QuotationRemovalSvc as any).deliver(w, party) as Promise<boolean>;

    expect(await deliver({ ...base, holdEndsAt: null }, "LAWYER")).to.equal(true);
    const ended = emails.pop()!;
    expect(ended.text).to.include("nothing more for you to do").and.to.not.match(/until\s*[.:]/);
    expect(ended.html).to.not.match(/until\s*\./);
    expect(ended.text).to.not.include("approve the case");

    // The client of a claim that has ended is not told the lawyer can still approve either.
    await deliver({ ...base, holdEndsAt: null }, "CLIENT");
    expect(emails.pop()!.text).to.not.include("can still approve");

    // With a hold still running the lawyer is still told when it ends.
    await deliver({ ...base, holdEndsAt: new Date(Date.now() + 24 * HOUR_MS).toISOString() }, "LAWYER");
    expect(emails.pop()!.text).to.match(/approve the case until \S+/);
  });

  it("a notice with nobody to send it to is recorded as skipped, not sent, and counted apart", async () => {
    const q = await seed({ clientId: uk.client, lawyerId: uk.lawB, status: "SENT" });
    const realFind = prisma.user.findUnique.bind(prisma.user);
    (prisma.user as any).findUnique = (args: any) => (args?.where?.id === uk.lawB ? Promise.resolve(null) : realFind(args));
    let first;
    try {
      first = await QuotationRemovalSvc.run({ apply: true });
    } finally {
      (prisma.user as any).findUnique = realFind;
    }
    expect(first.notices).to.deep.include({ sent: 1, skipped: 1, failed: 0 });
    expect(emails.map((m) => m.to)).to.deep.equal([`removal-${uk.client}@example.com`]);
    const rows = (await noticeRows()).filter((r) => (r.payload as any).quotationId === q.quotationId).map((r) => `${(r.payload as any).party}:${(r.payload as any).state}`).sort();
    expect(rows).to.deep.equal(["CLIENT:CLAIMED", "CLIENT:SENT", "LAWYER:CLAIMED", "LAWYER:SKIPPED"]);

    // A later run does not try again and still reports it apart.
    const second = await QuotationRemovalSvc.run({ apply: true });
    expect(second.notices).to.deep.include({ sent: 0, skipped: 1, failed: 0, alreadySent: 1 });
    expect(emails).to.have.length(1);
  });

  it("notice state: skipped is final", () => {
    expect(stateOf(["CLAIMED", "SKIPPED"])).to.equal("SKIPPED");
    expect(stateOf(["CLAIMED", "FAILED", "CLAIMED", "SKIPPED"])).to.equal("SKIPPED");
  });

  it("reads only the host and the database name out of the database URL, and only a host on this machine is local", () => {
    expect(databaseTarget("postgresql://app:s3cretpw@db.prod.example.com:5432/ilovelawyer?sslmode=require")).to.deep.equal({ host: "db.prod.example.com", name: "ilovelawyer", local: false });
    expect(databaseTarget("postgresql://postgres:pw@localhost:5432/r1r2")).to.deep.equal({ host: "localhost", name: "r1r2", local: true });
    expect(databaseTarget("postgresql://postgres:pw@127.0.0.1:55432/r1r2").local).to.equal(true);
    expect(databaseTarget("postgresql://postgres:pw@[::1]:5432/r1r2").local).to.equal(true);
    expect(databaseTarget("postgresql://u:pw@localhost.evil.example.com/x").local).to.equal(false);
    expect(databaseTarget(undefined)).to.deep.equal({ host: "unknown", name: "unknown", local: false });
    expect(databaseTarget("not a url").local).to.equal(false);
  });

  it("the script prints the database host (never the password) and refuses --apply on a host that is not this machine, even without NODE_ENV=production", (done) => {
    const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: "postgresql://app:Sup3rS3cretPw@db.prod.example.com:5432/ilovelawyer" };
    delete env.NODE_ENV;
    execFile(
      process.execPath,
      [path.join(process.cwd(), "node_modules/ts-node/dist/bin.js"), "--files", "scripts/withdraw-open-quotations.ts", "--apply"],
      { env, cwd: process.cwd(), timeout: 50_000 },
      (err, stdout, stderr) => {
        try {
          expect(err, "should exit with an error").to.not.equal(null);
          expect(stdout).to.include("host db.prod.example.com").and.to.include("NOT this machine");
          expect(stderr).to.include("--allow-production").and.to.include("db.prod.example.com");
          expect(`${stdout}${stderr}`).to.not.include("Sup3rS3cretPw");
          expect(stdout).to.not.include("APPLY");
          done();
        } catch (e) {
          done(e);
        }
      },
    );
  });

  it("the script refuses to write on production without the second flag", (done) => {
    execFile(
      process.execPath,
      [path.join(process.cwd(), "node_modules/ts-node/dist/bin.js"), "--files", "scripts/withdraw-open-quotations.ts", "--apply"],
      { env: { ...process.env, NODE_ENV: "production" }, cwd: process.cwd(), timeout: 50_000 },
      (err, _stdout, stderr) => {
        try {
          expect(err, "should exit with an error").to.not.equal(null);
          expect(stderr).to.include("--allow-production");
          done();
        } catch (e) {
          done(e);
        }
      },
    );
  });
});

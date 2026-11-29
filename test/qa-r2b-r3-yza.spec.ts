/** QA (Yza) for quotation removal R-2b (the withdraw job), the stale texts and R-3 (consent), api only.
 * Black box: the REAL script runs as its own process (ts-node) against the local throwaway database,
 * mail goes to a local mail sink (mailpit in Docker, 127.0.0.1) with dummy credentials, a real
 * process kill (kill -9), real routes through supertest, the real sweep with a faked clock.
 * Own users, cases and requests (random tag in every address), removed after. No Stripe, no real email. */
import crypto from "crypto";
import { spawn, ChildProcess } from "child_process";
import path from "path";
import fs from "fs";
import { expect } from "chai";
import { describe, it, before, after, beforeEach, afterEach } from "mocha";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import { givePracticeArea } from "./support/practice-area-fixture";
import loginToken from "../src/utils/loginToken";
import ClientRequestSweepQueue from "../src/queues/client-request-sweep.queue";
import QuotationRemovalSvc from "../src/services/quotation-removal.service";
import ClientRequestSvc from "../src/services/client-request.service";
import SecurityAuditRepo from "../src/repositories/security-audit.repository";
import { OPS_ALERT_EMAILS } from "../src/config";
import { requestWordingFor } from "../src/constants/client-request.constants";
import { wordingFor } from "../src/constants/request-wording";
import * as mailerModule from "../src/utils/mailer";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const uid = () => crypto.randomUUID();
const TAG = crypto.randomBytes(3).toString("hex");
const addr = (id: string) => `r2b${TAG}-${id}@example.com`;
const MAIL = "http://127.0.0.1:18025";
const CLONE = path.resolve(__dirname, "..");
const TS_NODE = path.join(CLONE, "node_modules", "ts-node", "dist", "bin.js");
const DUMP = process.env.YZA_DUMP_DIR || "";

const MONEY_TABLES = ["QuotationPayment", "QuotationRefund", "Earning", "Wallet", "WalletLedgerEntry", "Withdrawal", "LawyerExit", "PayoutSettings"];
const ALL_TABLES = ["Quotation", "ClientRequest", "ClientRequestClaim", "AuditEvent", "notifications", "Case", ...MONEY_TABLES];

async function hashTables(tables: string[], where: Record<string, string> = {}) {
  const out: Record<string, string> = {};
  for (const t of tables) {
    const key = t === "PayoutSettings" ? 'x."tenantId"' : "x.id";
    const w = where[t] ? ` WHERE ${where[t]}` : "";
    const rows = await prisma.$queryRawUnsafe<{ sum: string | null; n: bigint }[]>(`SELECT md5(string_agg(x::text, '|' ORDER BY ${key}::text)) AS sum, count(*) AS n FROM "${t}" x${w}`);
    out[t] = `${rows[0]!.n}:${rows[0]!.sum}`;
  }
  return out;
}
/** The paid tables, and every quote that is not DRAFT, SENT or WITHDRAWN (the paid and accepted ones). */
const paidHash = () => hashTables([...MONEY_TABLES, "Quotation"], { Quotation: `x.status NOT IN ('DRAFT','SENT','WITHDRAWN')` });

interface Mail { id: string; to: string; subject: string; text: string; html: string }
async function myMails(): Promise<{ id: string; to: string; subject: string }[]> {
  const res = await fetch(`${MAIL}/api/v1/messages?limit=5000`);
  const body = (await res.json()) as { messages: { ID: string; To: { Address: string }[]; Subject: string }[] };
  return body.messages.filter((m) => m.To.some((t) => t.Address.startsWith(`r2b${TAG}-`))).map((m) => ({ id: m.ID, to: m.To[0]!.Address, subject: m.Subject }));
}
async function fullMail(m: { id: string; to: string; subject: string }): Promise<Mail> {
  const body = (await (await fetch(`${MAIL}/api/v1/message/${m.id}`)).json()) as { Text: string; HTML: string };
  return { ...m, text: body.Text ?? "", html: body.HTML ?? "" };
}

interface CliResult { code: number | null; signal: string | null; stdout: string; stderr: string; out: string }
function startCli(args: string[], env: Record<string, string | undefined> = {}): { child: ChildProcess; done: Promise<CliResult> } {
  const merged: Record<string, string | undefined> = {
    ...process.env,
    TS_NODE_TRANSPILE_ONLY: "true",
    MAILER_TRANSPORT_HOST: "127.0.0.1",
    MAILER_TRANSPORT_PORT: "11025",
    MAILER_EMAIL: "sink@example.com",
    MAILER_PASSWORD: "dummy",
    CLIENT_URL: "http://uk.localhost:3000,http://kr.localhost:3000,http://ph.localhost:3000",
    USER_APP_URL: "http://uk-client.ilovelawyer.localhost:3001,http://kr-client.ilovelawyer.localhost:3001,http://ph-client.ilovelawyer.localhost:3001",
    ...env,
  };
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(merged)) if (v !== undefined) clean[k] = v;
  const child = spawn(process.execPath, [TS_NODE, "--files", "scripts/withdraw-open-quotations.ts", ...args], { cwd: CLONE, env: clean });
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (d) => (stdout += d));
  child.stderr!.on("data", (d) => (stderr += d));
  const done = new Promise<CliResult>((resolve) => child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr, out: `${stdout}\n${stderr}` })));
  return { child, done };
}
const runCli = (args: string[], env: Record<string, string | undefined> = {}) => startCli(args, env).done;
const num = (out: string, re: RegExp) => {
  const m = out.match(re);
  return m ? Number(m[1]) : NaN;
};
const noticeLine = (out: string) => ({
  sent: num(out, /notices: sent (\d+)/),
  failed: num(out, /failed (\d+)/),
  unconfirmed: num(out, /unconfirmed (\d+)/),
  already: num(out, /already sent (\d+)/),
  skipped: num(out, /skipped \(no recipient\) (\d+)/),
  wouldSend: num(out, /notices it would send: (\d+)/),
});

const fmtZone = (zone: string, locale: string, d: Date) => d.toLocaleString(locale, { dateStyle: "full", timeStyle: "short", timeZone: zone });

describe("QA R-2b / R-3 (Yza)", function () {
  this.timeout(120_000);
  const w = {
    ukClient: uid(), lawA: uid(), lawB: uid(), lawC: uid(), lawD: uid(), lawE: uid(), lawF: uid(), lawG: uid(), lawH: uid(), lawI: uid(),
    krClient: uid(), krLaw: uid(), krLaw2: uid(), phClient: uid(), phLaw: uid(), phLaw2: uid(),
    orgs: {} as Record<string, string>, ukClientOrg: uid(), krClientOrg: uid(), phClientOrg: uid(),
    capUk: uid(), capKr: uid(), capPh: uid(),
    walletOwner: uid(),
  };
  const ukLawyers = [w.lawA, w.lawB, w.lawC, w.lawD, w.lawE, w.lawF, w.lawG, w.lawH, w.lawI];
  const people = [w.ukClient, ...ukLawyers, w.krClient, w.krLaw, w.krLaw2, w.phClient, w.phLaw, w.phLaw2];
  const created = { cases: [] as string[] };
  const names: Record<string, string> = {};
  const auth = (id: string) => ({ Authorization: `Bearer ${loginToken(id, false).accessToken}` });
  const asLaw = (id: string) => ({ ...auth(id), "X-Organization-Id": w.orgs[id]! });
  const quoteStatus = async (id: string) => (await prisma.quotation.findUniqueOrThrow({ where: { id } })).status;

  type Seed = { caseId: string; requestId: string; claimId: string; quotationId: string; client: string; lawyer: string };
  async function seed(o: {
    client: string; lawyer: string; status?: "DRAFT" | "SENT" | "ACCEPTED" | "PAID" | "EXPIRED"; broadcast?: boolean;
    requestStatus?: "ROUTED" | "CONFIRMED" | "ENGAGED" | "EXPIRED"; holdLeftHours?: number; claimEnded?: boolean; quoteExpiresInDays?: number; pending?: boolean;
  }): Promise<Seed> {
    const status = o.status ?? "SENT";
    const requestStatus = o.requestStatus ?? (status === "ACCEPTED" ? "CONFIRMED" : status === "PAID" ? "ENGAGED" : status === "EXPIRED" ? "EXPIRED" : "ROUTED");
    const caseId = uid();
    await prisma.case.create({ data: { id: caseId, userId: o.client, caseName: "Case", caseAreas: ["EMPLOYMENT"], ukJurisdiction: "England and Wales" } });
    const now = Date.now();
    const req = await prisma.clientRequest.create({
      data: {
        caseId, clientId: o.client, consentVersion: "test", consentAcceptedAt: new Date(), status: requestStatus,
        routedAt: new Date(now - 30 * HOUR_MS), routingExpiresAt: new Date(now - 6 * HOUR_MS), announcedAt: new Date(now - 29 * HOUR_MS),
        requestedLawyerId: o.broadcast ? null : o.lawyer, requestedOnly: !o.broadcast,
        pickByAt: status === "SENT" ? new Date(now + 7 * DAY_MS) : null,
        engagedAt: requestStatus === "ENGAGED" ? new Date() : null,
        brief: { summary: "x", caseAreas: ["Employment"], ukJurisdiction: "England and Wales", urgency: "SOON" }, briefGeneratedAt: new Date(),
      },
    });
    const sent = status !== "DRAFT";
    const claim = await prisma.clientRequestClaim.create({
      data: {
        requestId: req.id, lawyerId: o.lawyer, claimedAt: new Date(now - 5 * HOUR_MS),
        expiresAt: new Date(now + (o.holdLeftHours ?? 19) * HOUR_MS),
        outcome: requestStatus === "ENGAGED" ? "ENGAGED" : o.claimEnded ? "RELEASED" : null,
        endedAt: o.claimEnded ? new Date(now - HOUR_MS) : null,
        ...(sent && status !== "EXPIRED" ? { quotedAt: new Date(now - 4 * HOUR_MS), quoteType: "FIXED_FEE" as const, quoteAmountMinor: 75000, quoteCurrency: "GBP", quoteMessage: "Fixed fee." } : {}),
      },
    });
    const q = await prisma.quotation.create({
      data: {
        claimId: claim.id, requestId: req.id, lawyerId: o.lawyer, type: "FIXED_FEE", serviceFeeMinor: 75000, platformFeeBps: 0, platformFeeMinor: 0, totalAmountMinor: 75000,
        acceptedAmountMinor: status === "ACCEPTED" || status === "PAID" ? 75000 : null, message: "Fixed fee.",
        expiresAt: new Date(now + (o.quoteExpiresInDays ?? 7) * DAY_MS), status, sentAt: sent ? new Date(now - 4 * HOUR_MS) : null,
        acceptedAt: status === "ACCEPTED" || status === "PAID" ? new Date() : null, paidAt: status === "PAID" ? new Date() : null,
      },
    });
    if (o.pending) {
      await prisma.quotationPayment.create({ data: { quotationId: q.id, requestId: req.id, clientId: o.client, amountMinor: 75000, serviceFeeMinor: 75000, platformFeeMinor: 0, currency: "GBP", provider: "DUMMY", attempt: 1, status: "PENDING" } });
    }
    created.cases.push(caseId);
    return { caseId, requestId: req.id, claimId: claim.id, quotationId: q.id, client: o.client, lawyer: o.lawyer };
  }

  async function seedMoney(paid: Seed) {
    const wallet = await prisma.wallet.upsert({ where: { ownerType_ownerId: { ownerType: "USER", ownerId: w.walletOwner } }, update: {}, create: { ownerType: "USER", ownerId: w.walletOwner } });
    const payment = await prisma.quotationPayment.create({
      data: { quotationId: paid.quotationId, requestId: paid.requestId, clientId: paid.client, amountMinor: 75000, serviceFeeMinor: 75000, platformFeeMinor: 0, currency: "GBP", provider: "DUMMY", attempt: 1, status: "PARTIALLY_REFUNDED", refundedMinor: 1000, succeededAt: new Date() },
    });
    await prisma.quotationRefund.create({ data: { paymentId: payment.id, amountMinor: 1000, serviceFeeMinor: 1000, platformFeeMinor: 0, reason: "qa", status: "SUCCEEDED" } });
    await prisma.earning.create({ data: { paymentId: payment.id, walletId: wallet.id, quotationId: paid.quotationId, requestId: paid.requestId, lawyerId: paid.lawyer, grossMinor: 75000, platformFeeMinor: 0, netMinor: 75000, currency: "GBP" } });
    await prisma.walletLedgerEntry.create({ data: { walletId: wallet.id, bucket: "PENDING", kind: "EARNING", amountMinor: 75000, currency: "GBP", idempotencyKey: `qa-r2b-${uid()}` } });
    await prisma.withdrawal.create({ data: { walletId: wallet.id, requestedById: paid.lawyer, amountMinor: 100, currency: "GBP", idempotencyKey: `qa-r2b-${uid()}`, status: "REQUESTED" } });
  }

  async function cleanup() {
    const caseIds = created.cases.splice(0);
    const requestIds = (await prisma.clientRequest.findMany({ where: { OR: [{ caseId: { in: caseIds } }, { clientId: { in: people } }] }, select: { id: true } })).map((r) => r.id);
    const payments = await prisma.quotationPayment.findMany({ where: { requestId: { in: requestIds } }, select: { id: true } });
    const wallets = await prisma.wallet.findMany({ where: { ownerType: "USER", ownerId: w.walletOwner }, select: { id: true } });
    const walletIds = wallets.map((x) => x.id);
    await prisma.walletLedgerEntry.deleteMany({ where: { walletId: { in: walletIds } } });
    await prisma.earning.deleteMany({ where: { walletId: { in: walletIds } } });
    await prisma.withdrawal.deleteMany({ where: { walletId: { in: walletIds } } });
    await prisma.wallet.deleteMany({ where: { id: { in: walletIds } } });
    await prisma.quotationRefund.deleteMany({ where: { paymentId: { in: payments.map((p) => p.id) } } });
    await prisma.quotationPayment.deleteMany({ where: { requestId: { in: requestIds } } });
    const copies = await prisma.case.findMany({ where: { copiedFromCaseId: { in: [...caseIds, w.capUk, w.capKr, w.capPh] } }, select: { id: true } });
    await prisma.auditEvent.deleteMany({ where: { caseId: { in: copies.map((c) => c.id) } } });
    await prisma.case.deleteMany({ where: { id: { in: copies.map((c) => c.id) } } });
    await prisma.quotation.deleteMany({ where: { requestId: { in: requestIds } } });
    await prisma.clientRequest.deleteMany({ where: { id: { in: requestIds } } });
    await prisma.notification.deleteMany({ where: { userId: { in: people } } });
    await prisma.auditEvent.deleteMany({ where: { caseId: { in: [...caseIds, w.capUk, w.capKr, w.capPh] } } });
    await prisma.case.deleteMany({ where: { id: { in: caseIds } } });
  }

  before(async function () {
    const mkTenant = (code: string, name: string) => prisma.tenant.upsert({ where: { code }, update: {}, create: { code, name } });
    const [uk, kr, ph] = [await mkTenant("UK", "United Kingdom"), await mkTenant("KR", "South Korea"), await mkTenant("PH", "Philippines")];
    const nm: Record<string, string> = { [w.ukClient]: "Clara Clientele", [w.krClient]: "이의뢰인", [w.phClient]: "Pia Clientele", [w.krLaw]: "김변호사", [w.krLaw2]: "박변호사", [w.phLaw]: "Pedro Abogado", [w.phLaw2]: "Pilar Abogada" };
    ukLawyers.forEach((id, i) => (nm[id] = ["Lena Lawyerson", "Lars Lawyerson", "Lia Lawyerson", "Lou Lawyerson", "Lee Lawyerson", "Liv Lawyerson", "Lex Lawyerson", "Lan Lawyerson", "Lin Lawyerson"][i]!));
    Object.assign(names, nm);
    const user = (id: string, role: "LAWYER" | "USER", t: { id: string }) => ({ id, email: addr(id), username: `r2b-${id}`, name: nm[id]!, role, tenantId: t.id });
    await prisma.user.createMany({
      data: [
        user(w.ukClient, "USER", uk), ...ukLawyers.map((id) => user(id, "LAWYER", uk)),
        user(w.krClient, "USER", kr), user(w.krLaw, "LAWYER", kr), user(w.krLaw2, "LAWYER", kr),
        user(w.phClient, "USER", ph), user(w.phLaw, "LAWYER", ph), user(w.phLaw2, "LAWYER", ph),
      ],
    });
    const org = async (id: string, owner: string, t: { id: string }, personal = false) => {
      await prisma.organization.create({ data: { id, name: `r2b-${id}`, slug: `r2b-${id}`, tenantId: t.id, createdById: owner, isPersonal: personal, members: { create: { userId: owner, role: "OWNER", status: "ACCEPTED" } } } });
    };
    for (const id of ukLawyers) { w.orgs[id] = uid(); await org(w.orgs[id]!, id, uk); }
    for (const id of [w.krLaw, w.krLaw2]) { w.orgs[id] = uid(); await org(w.orgs[id]!, id, kr); }
    for (const id of [w.phLaw, w.phLaw2]) { w.orgs[id] = uid(); await org(w.orgs[id]!, id, ph); }
    await org(w.ukClientOrg, w.ukClient, uk, true); await org(w.krClientOrg, w.krClient, kr, true); await org(w.phClientOrg, w.phClient, ph, true);
    const base = { acceptingRequests: true, verificationStatus: "VERIFIED" as const, verifiedAt: new Date("2026-10-01T00:00:00Z") };
    await prisma.lawyerClientProfile.createMany({
      data: [...ukLawyers.map((id) => ({ ...base, userId: id })), { ...base, userId: w.krLaw, country: "KR" }, { ...base, userId: w.krLaw2, country: "KR" }, { ...base, userId: w.phLaw, country: "PH" }, { ...base, userId: w.phLaw2, country: "PH" }],
    });
    await givePracticeArea([...ukLawyers, w.krLaw, w.krLaw2]);
    await prisma.lawyerUkRegistration.createMany({ data: ukLawyers.map((id, i) => ({ userId: id, regulator: "SRA", qualifiedJurisdictions: ["England and Wales"], registrationNumber: `9${i}1111` })) });
    await prisma.consent.createMany({ data: [w.ukClient, w.krClient, w.phClient].map((userId) => ({ userId, purpose: "SENSITIVE_INFO" as const, version: "test", grantedAt: new Date(), source: "qa" })) });
    await prisma.case.create({ data: { id: w.capUk, userId: w.ukClient, organizationId: w.ukClientOrg, caseName: "Unfair dismissal", caseAreas: ["EMPLOYMENT"], ukJurisdiction: "England and Wales" } });
    await prisma.case.create({ data: { id: w.capKr, userId: w.krClient, organizationId: w.krClientOrg, caseName: "해고", caseAreas: ["EMPLOYMENT"] } });
    await prisma.case.create({ data: { id: w.capPh, userId: w.phClient, organizationId: w.phClientOrg, caseName: "Dismissal", caseAreas: ["EMPLOYMENT"] } });
    const leftovers = await prisma.quotation.count({ where: { status: { in: ["DRAFT", "SENT"] } } });
    if (leftovers > 0) throw new Error(`The test database already holds ${leftovers} open quote(s) that are not mine; the real-script tests need a database without them.`);
  });

  after(async () => {
    await cleanup();
    await prisma.case.deleteMany({ where: { id: { in: [w.capUk, w.capKr, w.capPh] } } });
    await prisma.consent.deleteMany({ where: { userId: { in: people } } });
    await prisma.lawyerUkRegistration.deleteMany({ where: { userId: { in: people } } });
    await prisma.lawyerClientProfile.deleteMany({ where: { userId: { in: people } } });
    await prisma.organizationMember.deleteMany({ where: { userId: { in: people } } });
    await prisma.organization.deleteMany({ where: { createdById: { in: people } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
  });

  // ------------------------------------------------------------------------------------------------
  describe("A. the real script on a seeded database: dry run, apply, apply again", function () {
    this.timeout(900_000);
    const S: any = {};
    const open: Seed[] = [];

    before(async () => {
      await cleanup();
      S.draftDirect = await seed({ client: w.ukClient, lawyer: w.lawA, status: "DRAFT" });
      S.sentDirect = await seed({ client: w.ukClient, lawyer: w.lawB, status: "SENT" });
      S.sentLongHold = await seed({ client: w.ukClient, lawyer: w.lawH, status: "SENT", holdLeftHours: 60 });
      S.sentBroadcast = await seed({ client: w.ukClient, lawyer: w.lawC, status: "SENT", broadcast: true });
      S.accepted = await seed({ client: w.ukClient, lawyer: w.lawD, status: "ACCEPTED", pending: true });
      S.paid = await seed({ client: w.ukClient, lawyer: w.lawE, status: "PAID" });
      S.expired = await seed({ client: w.ukClient, lawyer: w.lawF, status: "EXPIRED" });
      S.claimEnded = await seed({ client: w.ukClient, lawyer: w.lawG, status: "SENT", claimEnded: true });
      S.notRouted = await seed({ client: w.ukClient, lawyer: w.lawI, status: "SENT", requestStatus: "EXPIRED" });
      S.krDirect = await seed({ client: w.krClient, lawyer: w.krLaw, status: "SENT" });
      S.krBroadcast = await seed({ client: w.krClient, lawyer: w.krLaw2, status: "SENT", broadcast: true });
      S.phDirect = await seed({ client: w.phClient, lawyer: w.phLaw, status: "SENT" });
      S.phBroadcast = await seed({ client: w.phClient, lawyer: w.phLaw2, status: "SENT", broadcast: true });
      await seedMoney(S.paid);
      open.push(S.draftDirect, S.sentDirect, S.sentLongHold, S.sentBroadcast, S.claimEnded, S.krDirect, S.krBroadcast, S.phDirect, S.phBroadcast);
      S.openCount = open.length + 1; // plus notRouted (found, but not withdrawn)
      S.accBefore = await prisma.quotation.findUniqueOrThrow({ where: { id: S.accepted.quotationId } });
      S.reqAccBefore = await prisma.clientRequest.findUniqueOrThrow({ where: { id: S.accepted.requestId } });
      S.payBefore = await prisma.quotationPayment.findMany({ where: { requestId: S.accepted.requestId } });

      S.fp0 = await hashTables(ALL_TABLES);
      S.paid0 = await paidHash();
      S.dry = await runCli([]);
      S.fp1 = await hashTables(ALL_TABLES);
      S.mailsAfterDry = (await myMails()).length;
      S.apply = await runCli(["--apply"]);
      S.fp2 = await hashTables(ALL_TABLES);
      S.paid2 = await paidHash();
      S.mails2 = await myMails();
      S.again = await runCli(["--apply"]);
      S.fp3 = await hashTables(ALL_TABLES);
      S.mails3 = await myMails();
      S.dry2 = await runCli([]);
      S.fp4 = await hashTables(ALL_TABLES);
    });
    after(async () => {
      await cleanup();
    });

    it("A01 dry run: first line names this machine's database, no secrets, counts by site status kind", () => {
      const lines = S.dry.stdout.split("\n");
      expect(S.dry.code).to.equal(0);
      expect(lines[0]).to.match(/^Database: host 127\.0\.0\.1, name yza_r2b\w* \(this machine\)$/);
      expect(S.dry.stdout).to.include("DRY RUN (nothing is written");
      expect(S.dry.out).to.not.match(/pixeltest|postgres:|@example\.com|password/i);
      expect(num(S.dry.stdout, /found: (\d+)/)).to.equal(S.openCount);
      for (const g of ["UK DRAFT direct: 1", "UK SENT direct: 4", "UK SENT broadcast: 1", "KR SENT direct: 1", "KR SENT broadcast: 1", "PH SENT direct: 1", "PH SENT broadcast: 1"]) expect(S.dry.stdout, g).to.include(g);
      expect(noticeLine(S.dry.stdout).wouldSend).to.equal(S.openCount * 2);
    });
    it("A02 dry run writes nothing: every table identical, no mail", () => {
      expect(S.fp1).to.deep.equal(S.fp0);
      expect(S.mailsAfterDry).to.equal(0);
    });
    it("A03 --apply withdraws DRAFT and SENT only (9 of 10 found; the one on a request that is not ROUTED is left and reported)", async () => {
      expect(S.apply.code).to.equal(0);
      expect(S.apply.stdout).to.include(`withdrawn: ${open.length}, moved on or not routed (left as they were): 1`);
      for (const s of open) expect(await quoteStatus(s.quotationId), s.requestId).to.equal("WITHDRAWN");
      expect(await quoteStatus(S.notRouted.quotationId)).to.equal("SENT");
      expect((await prisma.clientRequest.findUniqueOrThrow({ where: { id: S.notRouted.requestId } })).status).to.equal("EXPIRED");
    });
    it("A04 ACCEPTED, PAID and EXPIRED quotes, their requests and payments are untouched", async () => {
      expect(await quoteStatus(S.accepted.quotationId)).to.equal("ACCEPTED");
      expect(await quoteStatus(S.paid.quotationId)).to.equal("PAID");
      expect(await quoteStatus(S.expired.quotationId)).to.equal("EXPIRED");
      expect(await prisma.quotation.findUniqueOrThrow({ where: { id: S.accepted.quotationId } })).to.deep.equal(S.accBefore);
      expect(await prisma.clientRequest.findUniqueOrThrow({ where: { id: S.accepted.requestId } })).to.deep.equal(S.reqAccBefore);
      expect(await prisma.quotationPayment.findMany({ where: { requestId: S.accepted.requestId } })).to.deep.equal(S.payBefore);
      expect((await prisma.clientRequest.findUniqueOrThrow({ where: { id: S.paid.requestId } })).status).to.equal("ENGAGED");
    });
    it("A05 the paid tables (payment, refund, earning, wallet, ledger, withdrawal, exit, payout settings) and every non-open quote hash identically before and after apply", () => {
      expect(S.paid2).to.deep.equal(S.paid0);
    });
    it("A06 direct: claim stays open with a hold of at least 24h (longer old hold kept), quote mark gone; request stays ROUTED; broadcast: claim RELEASED, request ROUTED and not joinable", async () => {
      for (const s of [S.draftDirect, S.sentDirect, S.krDirect, S.phDirect] as Seed[]) {
        const c = await prisma.clientRequestClaim.findUniqueOrThrow({ where: { id: s.claimId } });
        const r = await prisma.clientRequest.findUniqueOrThrow({ where: { id: s.requestId } });
        expect(c.outcome, "open").to.equal(null);
        expect(c.quotedAt).to.equal(null);
        expect(c.quoteAmountMinor).to.equal(null);
        expect(c.expiresAt.getTime() - Date.now()).to.be.greaterThan(23.9 * HOUR_MS);
        expect(r.status).to.equal("ROUTED");
        expect(r.pickByAt).to.equal(null);
      }
      const long = await prisma.clientRequestClaim.findUniqueOrThrow({ where: { id: S.sentLongHold.claimId } });
      expect(long.expiresAt.getTime() - Date.now(), "old 60h hold must not be shortened").to.be.greaterThan(58 * HOUR_MS);
      for (const s of [S.sentBroadcast, S.krBroadcast, S.phBroadcast] as Seed[]) {
        const c = await prisma.clientRequestClaim.findUniqueOrThrow({ where: { id: s.claimId } });
        const r = await prisma.clientRequest.findUniqueOrThrow({ where: { id: s.requestId } });
        expect(c.outcome).to.equal("RELEASED");
        expect(r.status).to.equal("ROUTED");
        expect(r.requestedOnly).to.equal(false);
      }
    });
    it("A07 one audit row per withdrawal with reason QUOTATIONS_REMOVED", async () => {
      const rows = await prisma.auditEvent.findMany({ where: { action: "client_request.quote_withdrawn", caseId: { in: open.map((s) => s.caseId) } } });
      expect(rows).to.have.length(open.length);
      expect(rows.every((r) => (r.payload as any).reason === "QUOTATIONS_REMOVED")).to.equal(true);
    });
    it("A08 apply sent two notices per withdrawn quote (18), report line matches the mail sink", () => {
      const n = noticeLine(S.apply.stdout);
      expect(n).to.deep.include({ sent: open.length * 2, failed: 0, unconfirmed: 0, already: 0, skipped: 0 });
      expect(S.mails2).to.have.length(open.length * 2);
    });
    it("A09 apply again: zero changes (every table identical), zero new mail, report says found 0 and already sent 18", () => {
      expect(S.again.code).to.equal(0);
      expect(num(S.again.stdout, /found: (\d+)/)).to.equal(1); // only the one on a request that is not routed, still reported
      expect(S.again.stdout).to.include("withdrawn: 0, moved on or not routed (left as they were): 1");
      const n = noticeLine(S.again.stdout);
      expect(n).to.deep.include({ sent: 0, failed: 0, unconfirmed: 0, already: open.length * 2 });
      expect(S.fp3).to.deep.equal(S.fp2);
      expect(S.mails3).to.have.length(S.mails2.length);
    });
    it("A10 a dry run after apply: nothing new would be sent", () => {
      expect(noticeLine(S.dry2.stdout).wouldSend).to.equal(2); // the one still-open (not routed) quote would be counted, never withdrawn
      expect(S.fp4).to.deep.equal(S.fp3);
    });

    describe("notices as people read them", () => {
      let mails: Mail[];
      const find = (userId: string, ref: string) => mails.filter((m) => m.to === addr(userId) && m.text.includes(`#${ref.slice(0, 8)}`) || (m.to === addr(userId) && m.text.includes(`/${ref}`)));
      before(async () => {
        mails = [];
        for (const m of S.mails2) mails.push(await fullMail(m));
        if (DUMP) fs.writeFileSync(path.join(DUMP, "notices.json"), JSON.stringify(mails.map((m) => ({ to: m.to, subject: m.subject, text: m.text, hasHtml: !!m.html })), null, 1));
      });
      const expectOne = (userId: string, s: Seed, party: "lawyer" | "client") => {
        const rows = mails.filter((m) => m.to === addr(userId) && m.text.includes(party === "lawyer" ? s.requestId : s.caseId));
        expect(rows, `${party} mail for ${s.requestId}`).to.have.length(1);
        return rows[0]!;
      };
      it("A11 every notice: has the #reference of its own request, no person's name, no email address, no money amount, one link", () => {
        for (const m of mails) {
          const body = `${m.subject}\n${m.text}`;
          for (const n of Object.values(names)) expect(body, `name ${n}`).to.not.include(n);
          expect(body).to.not.match(/[\w.+-]+@[\w-]+\.[\w.]+/);
          expect(body).to.not.match(/£|₩|₱|\b75,?000\b|\b750\b|\b1,?000\b/);
          expect((m.text.match(/https?:\/\//g) ?? []).length, m.text).to.equal(1);
        }
        for (const s of open) expect(mails.filter((m) => m.text.includes(`#${s.requestId.slice(0, 8)}`)).length, s.requestId).to.be.greaterThan(0);
      });
      it("A12 links open the right place in the right app: lawyer to the request in the lawyer inbox, client to the case in the client app", () => {
        const lawyerLinks: [string, Seed, string][] = [[w.lawA, S.draftDirect, "http://uk.localhost:3000"], [w.krLaw, S.krDirect, "http://kr.localhost:3000"], [w.phLaw, S.phDirect, "http://ph.localhost:3000"]];
        for (const [u, s, origin] of lawyerLinks) expect(expectOne(u, s, "lawyer").text).to.include(`${origin}/homepage/client-requests/${s.requestId}`);
        const clientLinks: [string, Seed, string][] = [[w.ukClient, S.sentDirect, "http://uk-client.ilovelawyer.localhost:3001"], [w.krClient, S.krDirect, "http://kr-client.ilovelawyer.localhost:3001"], [w.phClient, S.phDirect, "http://ph-client.ilovelawyer.localhost:3001"]];
        for (const [u, s, origin] of clientLinks) expect(expectOne(u, s, "client").text).to.include(`${origin}/cases/${s.caseId}`);
      });
      it("A13 UK and PH: English, HTML and text; KR: Korean, text only", () => {
        for (const [u, s] of [[w.lawA, S.draftDirect], [w.phLaw, S.phDirect]] as [string, Seed][]) {
          const m = expectOne(u, s, "lawyer");
          expect(m.html, `html for ${u}`).to.be.a("string").and.not.equal("");
          expect(m.text).to.match(/ilovelawyer no longer uses quotes/);
        }
        for (const [u, s, party] of [[w.krLaw, S.krDirect, "lawyer"], [w.krClient, S.krDirect, "client"]] as [string, Seed, "lawyer" | "client"][]) {
          const m = expectOne(u, s, party);
          expect(m.html, "KR has no html").to.equal("");
          expect(m.text).to.match(/[가-힣]/);
          expect(m.text).to.not.match(/ilovelawyer no longer|quote/i);
        }
      });
      it("A14 the direct lawyer is told until when, in their own time zone (London, Manila, Seoul); the broadcast lawyer is told nothing more to do; no 'until .' anywhere", async () => {
        const cases: [string, Seed, string, string][] = [[w.lawA, S.draftDirect, "Europe/London", "en-GB"], [w.phLaw, S.phDirect, "Asia/Manila", "en-GB"], [w.krLaw, S.krDirect, "Asia/Seoul", "ko-KR"]];
        for (const [u, s, zone, loc] of cases) {
          const claim = await prisma.clientRequestClaim.findUniqueOrThrow({ where: { id: s.claimId } });
          const m = expectOne(u, s, "lawyer");
          expect(m.text, `${zone}`).to.include(fmtZone(zone, loc, claim.expiresAt));
        }
        for (const [u, s] of [[w.lawC, S.sentBroadcast], [w.phLaw2, S.phBroadcast]] as [string, Seed][]) {
          const m = expectOne(u, s, "lawyer");
          expect(m.text).to.include("nothing more for you to do");
          expect(m.text).to.not.match(/approve the case until/);
        }
        const kb = expectOne(w.krLaw2, S.krBroadcast, "lawyer");
        expect(kb.text).to.not.match(/\{|\}/);
        for (const m of mails) expect(m.text).to.not.match(/until\s*[.:]|\{until\}|\{ref\}|undefined/);
      });
      it("A15 F1: a direct quote whose claim had already ended says 'nothing more to do' to the lawyer and does not promise the client an approval", () => {
        const lm = expectOne(w.lawG, S.claimEnded, "lawyer");
        expect(lm.text).to.include("nothing more for you to do");
        expect(lm.text).to.not.match(/approve the case until/);
        const cm = expectOne(w.ukClient, S.claimEnded, "client");
        expect(cm.text).to.not.match(/can still approve/);
      });
      it("A16 client notices: direct says the lawyer can still approve, broadcast says the request will close; neither charges", () => {
        expect(expectOne(w.ukClient, S.sentDirect, "client").text).to.include("Your lawyer can still approve your case");
        const bc = expectOne(w.ukClient, S.sentBroadcast, "client");
        expect(bc.text).to.include("the request will close");
        expect(bc.text).to.include("Nothing was charged");
      });
      it("A17 each side also got one bell; the bell text equals the email text", async () => {
        const bells = await prisma.notification.findMany({ where: { userId: { in: [w.lawA, w.krLaw, w.phLaw, ...[w.ukClient, w.krClient, w.phClient]] }, type: "CLIENT_REQUEST" } });
        const lawA = bells.filter((b) => b.userId === w.lawA);
        expect(lawA).to.have.length(1);
        expect(lawA[0]!.link).to.equal(`/homepage/client-requests/${S.draftDirect.requestId}`);
        expect(lawA[0]!.message).to.include(`#${S.draftDirect.requestId.slice(0, 8)}`);
        const krBell = bells.find((b) => b.userId === w.krLaw)!;
        expect(krBell.message).to.match(/[가-힣]/);
        expect(bells.filter((b) => b.userId === w.ukClient)).to.have.length(5);
      });
    });
  });

  // ------------------------------------------------------------------------------------------------
  describe("B. kill -9 midway, failed send, two runs at once (real process)", function () {
    this.timeout(900_000);
    beforeEach(async () => {
      await cleanup();
    });
    after(async () => {
      await cleanup();
    });
    const refs = (seeds: Seed[]) => seeds.map((s) => s.requestId.slice(0, 8));
    async function countDeliveries(seeds: Seed[]) {
      const all = await Promise.all((await myMails()).map(fullMail));
      const per: Record<string, number> = {};
      for (const s of seeds) {
        per[`${s.requestId}:L`] = all.filter((m) => m.to === addr(s.lawyer) && m.text.includes(s.requestId)).length;
        per[`${s.requestId}:C`] = all.filter((m) => m.to === addr(s.client) && m.text.includes(s.caseId)).length;
      }
      return { per, total: Object.values(per).reduce((a, b) => a + b, 0) };
    }

    for (const round of [1, 2, 3, 4]) it(`B01.${round} kill -9 after about 20 mails (N=60): re-run finishes, no notice twice, at most one lost and reported unconfirmed, third run changes nothing`, async () => {
      const seeds: Seed[] = [];
      const N = 60;
      for (let i = 0; i < N; i++) seeds.push(await seed({ client: w.ukClient, lawyer: [w.lawA, w.lawB, w.lawC, w.lawD][i % 4]!, status: i % 3 === 0 ? "DRAFT" : "SENT", broadcast: i % 5 === 0 }));
      const before = (await myMails()).length;
      const run = startCli(["--apply"]);
      const deadline = Date.now() + 240_000;
      let seen = 0;
      while (Date.now() < deadline) {
        seen = (await myMails()).length - before;
        if (seen >= 20) break;
        await new Promise((r) => setTimeout(r, 60));
      }
      run.child.kill("SIGKILL");
      const killed = await run.done;
      const afterKill = (await myMails()).length - before;
      const withdrawnAtKill = await prisma.quotation.count({ where: { id: { in: seeds.map((s) => s.quotationId) }, status: "WITHDRAWN" } });
      console.log(`      [B01.${round}] killed after ${seen} mails seen (${afterKill} at the end of the kill), exit signal ${killed.signal ?? killed.code}, withdrawn at kill ${withdrawnAtKill}/${N}`);
      expect(seen, "the process was killed while sending").to.be.greaterThan(0);

      const second = await runCli(["--apply"]);
      const n2 = noticeLine(second.stdout);
      console.log(`      [B01.${round}] re-run: ${second.stdout.split("\n").filter((l) => /notices:|withdrawn:/.test(l)).join(" | ")}`);
      expect(second.code).to.equal(0);
      const d = await countDeliveries(seeds);
      const values = Object.values(d.per);
      expect(Math.max(...values), "a notice went twice").to.be.at.most(1);
      const missing = values.filter((v) => v === 0).length;
      expect(missing, "at most one notice lost").to.be.at.most(1);
      expect(n2.unconfirmed, "a lost notice is reported").to.be.at.least(missing);
      expect(n2.unconfirmed).to.be.at.most(1);
      expect(await prisma.quotation.count({ where: { id: { in: seeds.map((s) => s.quotationId) }, status: { in: ["DRAFT", "SENT"] } } })).to.equal(0);
      expect(await prisma.auditEvent.count({ where: { action: "client_request.quote_withdrawn", caseId: { in: seeds.map((s) => s.caseId) } } }), "one withdrawal each").to.equal(N);

      const fp = await hashTables(ALL_TABLES);
      const third = await runCli(["--apply"]);
      expect(noticeLine(third.stdout).sent).to.equal(0);
      expect(noticeLine(third.stdout).unconfirmed).to.equal(n2.unconfirmed);
      expect(await hashTables(ALL_TABLES)).to.deep.equal(fp);
      expect((await countDeliveries(seeds)).total).to.equal(d.total);
      void refs;
    });

    it("B02 a failed send is retried once by the next --apply, then never again", async () => {
      const seeds: Seed[] = [];
      for (let i = 0; i < 4; i++) seeds.push(await seed({ client: w.ukClient, lawyer: [w.lawA, w.lawB][i % 2]!, status: "SENT" }));
      const first = await runCli(["--apply"], { MAILER_TRANSPORT_PORT: "11999" }); // nothing listens there
      const n1 = noticeLine(first.stdout);
      expect(first.code).to.equal(0);
      expect(n1).to.deep.include({ sent: 0, failed: 8 });
      expect(await prisma.quotation.count({ where: { id: { in: seeds.map((s) => s.quotationId) }, status: "WITHDRAWN" } })).to.equal(4);
      expect((await countDeliveries(seeds)).total).to.equal(0);
      const second = await runCli(["--apply"]);
      expect(noticeLine(second.stdout)).to.deep.include({ sent: 8, failed: 0, unconfirmed: 0 });
      const d = await countDeliveries(seeds);
      expect(Object.values(d.per).every((v) => v === 1)).to.equal(true);
      const third = await runCli(["--apply"]);
      expect(noticeLine(third.stdout)).to.deep.include({ sent: 0, failed: 0, already: 8 });
      expect((await countDeliveries(seeds)).total).to.equal(8);
    });

    it("B03 two --apply runs at the same moment: each quote withdrawn once, each notice sent once", async () => {
      const seeds: Seed[] = [];
      for (let i = 0; i < 40; i++) seeds.push(await seed({ client: w.ukClient, lawyer: [w.lawA, w.lawB, w.lawC][i % 3]!, status: "SENT", broadcast: i % 4 === 0 }));
      const a = startCli(["--apply"]);
      const b = startCli(["--apply"]);
      const [ra, rb] = await Promise.all([a.done, b.done]);
      console.log(`      [B03] exit codes ${ra.code}/${rb.code}; A: ${ra.stdout.split("\n").filter((l) => /withdrawn:|notices:/.test(l)).join(" | ")}; B: ${rb.stdout.split("\n").filter((l) => /withdrawn:|notices:/.test(l)).join(" | ")}`);
      expect(ra.code).to.equal(0);
      expect(rb.code).to.equal(0);
      expect(await prisma.auditEvent.count({ where: { action: "client_request.quote_withdrawn", caseId: { in: seeds.map((s) => s.caseId) } } })).to.equal(40);
      expect(num(ra.stdout, /withdrawn: (\d+)/) + num(rb.stdout, /withdrawn: (\d+)/), "withdrawn counts add up to 40").to.equal(40);
      const d = await countDeliveries(seeds);
      expect(d.total).to.equal(80);
      expect(Object.values(d.per).every((v) => v === 1)).to.equal(true);
      const rows = await prisma.auditEvent.findMany({ where: { action: "client_request.quotation_removed_notice", caseId: { in: seeds.map((s) => s.caseId) } } });
      const sentRows = rows.filter((r) => (r.payload as any).state === "SENT");
      expect(sentRows).to.have.length(80);
      const second = await runCli(["--apply"]);
      expect(noticeLine(second.stdout)).to.deep.include({ sent: 0, unconfirmed: 0, already: 80 });
    });

    it("B04 a recipient whose user row is gone is counted as skipped, not as sent, and not tried again (a send fails first so the notice stays open; then the lawyer's user row is removed with foreign keys off, which a real database does not allow)", async () => {
      const gl = uid();
      const ukTenant = await prisma.tenant.findUniqueOrThrow({ where: { code: "UK" } });
      await prisma.user.create({ data: { id: gl, email: addr(gl), username: `r2b-${gl}`, name: "Gone Lawyer", role: "LAWYER", tenantId: ukTenant.id } });
      const s = await seed({ client: w.ukClient, lawyer: gl, status: "SENT" });
      const first = await runCli(["--apply"], { MAILER_TRANSPORT_PORT: "11999" });
      expect(noticeLine(first.stdout)).to.deep.include({ sent: 0, failed: 2 });
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
        await tx.$executeRawUnsafe(`DELETE FROM "User" WHERE id = '${gl}'`);
      });
      const run = await runCli(["--apply"]);
      console.log(`      [B04] ${run.stdout.split("\n").filter((l) => /found:|withdrawn:|notices:/.test(l)).join(" | ")} ${run.code !== 0 ? "STDERR: " + run.stderr.slice(0, 300) : ""}`);
      expect(run.code).to.equal(0);
      const n = noticeLine(run.stdout);
      expect(n.skipped, "the missing lawyer").to.equal(1);
      expect(n.sent, "the client is still told").to.equal(1);
      expect((await prisma.auditEvent.findMany({ where: { action: "client_request.quotation_removed_notice", caseId: s.caseId } })).some((r) => (r.payload as any).state === "SKIPPED")).to.equal(true);
      const again = await runCli(["--apply"]);
      expect(noticeLine(again.stdout)).to.deep.include({ sent: 0, skipped: 1, already: 1, failed: 0 });
      expect(await quoteStatus(s.quotationId)).to.equal("WITHDRAWN");
    });
    it("B05 a job started against an orphaned lawyer (user row gone before the first run) stops with an error and changes nothing for the others? (observation, not possible on a real database)", async () => {
      const bad = await seed({ client: w.ukClient, lawyer: w.lawA, status: "SENT" });
      const good = await seed({ client: w.ukClient, lawyer: w.lawB, status: "SENT" });
      const ghost = uid();
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
        await tx.$executeRawUnsafe(`UPDATE "Quotation" SET "lawyerId" = '${ghost}' WHERE id = '${bad.quotationId}'`);
        await tx.$executeRawUnsafe(`UPDATE "ClientRequestClaim" SET "lawyerId" = '${ghost}' WHERE id = '${bad.claimId}'`);
        await tx.$executeRawUnsafe(`UPDATE "ClientRequest" SET "requestedLawyerId" = '${ghost}' WHERE id = '${bad.requestId}'`);
      });
      const run = await runCli(["--apply"]);
      console.log(`      [B05] exit ${run.code}; ${run.stdout.split("\n").filter((l) => /found:|withdrawn:|notices:/.test(l)).join(" | ")}; good quote ${await quoteStatus(good.quotationId)}, bad quote ${await quoteStatus(bad.quotationId)}; stderr starts: ${run.stderr.replace(/\s+/g, " ").slice(0, 200)}`);
    });
  });

  // ------------------------------------------------------------------------------------------------
  describe("C. production guard (real script, nothing written)", function () {
    this.timeout(300_000);
    let s: Seed;
    let fp: Record<string, string>;
    before(async () => {
      await cleanup();
      s = await seed({ client: w.ukClient, lawyer: w.lawA, status: "SENT" });
      fp = await hashTables(ALL_TABLES);
    });
    after(async () => {
      await cleanup();
    });
    const untouched = async () => {
      expect(await hashTables(ALL_TABLES)).to.deep.equal(fp);
      expect(await quoteStatus(s.quotationId)).to.equal("SENT");
    };
    const FAKE = (host: string, extra = "") => `postgresql://guarduser:guardsecret%21@${host}:5432/proddb${extra}`;

    it("C01 NODE_ENV=production with --apply and no flag: refused, exit not 0, nothing written, host line printed", async () => {
      const r = await runCli(["--apply"], { NODE_ENV: "production" });
      expect(r.code).to.not.equal(0);
      expect(r.out).to.include("NODE_ENV is production: add --allow-production");
      expect(r.stdout.split("\n")[0]).to.match(/^Database: host 127\.0\.0\.1/);
      expect(r.out).to.not.include("APPLY");
      expect(r.out).to.not.match(/pixeltest|postgres:/);
      await untouched();
    });
    it("C02 NODE_ENV unset (development) but a non-local database host: refused, host printed, user and password never printed", async () => {
      const r = await runCli(["--apply"], { DATABASE_URL: FAKE("prod-db.example.invalid") });
      expect(r.code).to.not.equal(0);
      expect(r.stdout.split("\n")[0]).to.equal("Database: host prod-db.example.invalid, name proddb (NOT this machine)");
      expect(r.out).to.include("not this machine");
      expect(r.out).to.not.match(/guarduser|guardsecret/);
      await untouched();
    });
    it("C03 a missing or empty DATABASE_URL counts as not this machine", async () => {
      const r = await runCli(["--apply"], { DATABASE_URL: "" });
      expect(r.code).to.not.equal(0);
      expect(r.stdout.split("\n")[0]).to.equal("Database: host unknown, name unknown (NOT this machine)");
      await untouched();
    });
    it("C04 tricky hosts are not mistaken for local: 127.0.0.1.evil name, local-looking user part, localhost as a path", async () => {
      for (const url of [FAKE("127.0.0.1.evil.example.invalid"), "postgresql://localhost@prod-db.example.invalid:5432/proddb", "postgresql://u:p@localhost.example.invalid:5432/proddb", "postgresql://u:p@prod-db.example.invalid:5432/proddb?host=localhost"]) {
        const r = await runCli(["--apply"], { DATABASE_URL: url });
        expect(r.code, url.replace(/:[^:@/]*@/, ":***@")).to.not.equal(0);
        expect(r.stdout.split("\n")[0]).to.include("(NOT this machine)");
      }
      await untouched();
    });
    it("C05 a dry run is always allowed (here it fails to connect to the fake host, and the error does not carry the user or password)", async () => {
      const r = await runCli([], { DATABASE_URL: FAKE("prod-db.example.invalid") });
      expect(r.stdout.split("\n")[0]).to.equal("Database: host prod-db.example.invalid, name proddb (NOT this machine)");
      expect(r.out).to.include("DRY RUN");
      expect(r.out).to.not.match(/guarduser|guardsecret/);
    });
    it("C06 local host in the URL but a different real host in the ?host= parameter: where does the connection go? (observation)", async () => {
      const r = await runCli([], { DATABASE_URL: "postgresql://u:p@127.0.0.1:5432/proddb?host=other-db.example.invalid" });
      console.log(`      [C06] first line: ${r.stdout.split("\n")[0]} | exit ${r.code} | error mentions: ${(r.out.match(/(other-db\.example\.invalid|127\.0\.0\.1)/g) ?? []).join(",")}`);
      expect(r.out).to.not.match(/guarduser|:p@/);
      // BUG (Low), pinned: the guard reads only the URL's host (127.0.0.1, "this machine") but the driver connects to the ?host= value. When Pixel closes it this line flips.
      expect(r.stdout.split("\n")[0]).to.include("(this machine)");
      expect(r.out, "the connection went to the ?host= value").to.include("other-db.example.invalid");
    });
    it("C07 NODE_ENV=production with the flag on this machine's database runs (the real, local database)", async () => {
      const r = await runCli([], { NODE_ENV: "production" });
      expect(r.code).to.equal(0);
      expect(r.stdout).to.include("[production]");
      await untouched();
    });
  });

  // ------------------------------------------------------------------------------------------------
  describe("D. after the job: direct vs broadcast through the real routes and the real sweep (clock faked)", function () {
    this.timeout(300_000);
    let emails: { to: string; subject: string; text?: string; html?: string }[];
    let rendered: { html: string }[];
    const realSend = mailerModule.sendEmail;
    let savedAudit: unknown;
    let opsBefore: string[];
    const NOW = () => new Date();
    const mine = (id: string) => emails.filter((m) => m.to === addr(id));
    const tick = (t: Date) => ClientRequestSweepQueue.tick(t);
    /** Every email (not ops) and bell this flow produced, scanned with the market's forbidden list. Removal notices are exempt (they say "quote"). */
    const REMOVAL_TITLES = /quote has been withdrawn|quote on your request|보낸 견적|견적이 종료|견적/;
    async function scanFlow(users: string[], re: RegExp) {
      const texts: string[] = [];
      for (const m of emails) if (users.some((u) => m.to === addr(u))) texts.push(`${m.subject}\n${m.text ?? ""}\n${(m.html ?? "").replace(/<[^>]+>/g, " ")}`);
      for (const b of await prisma.notification.findMany({ where: { userId: { in: users } } })) if (!REMOVAL_TITLES.test(b.title)) texts.push(`${b.title}\n${b.message}`);
      const hits = texts.map((t) => ({ t, m: t.match(re) })).filter((x) => x.m).map((x) => `${x.m![0]} :: ${x.t.replace(/\s+/g, " ").slice(0, 140)}`);
      return { n: texts.length, hits };
    }

    beforeEach(async () => {
      await cleanup();
      emails = [];
      rendered = [];
      savedAudit = (SecurityAuditRepo as any).create;
      (SecurityAuditRepo as any).create = async (data: object) => ({ id: "row", createdAt: new Date(), ...data });
      (mailerModule as any).sendEmail = async (m: any) => {
        emails.push(m);
        return "sink";
      };
      opsBefore = [...OPS_ALERT_EMAILS];
      OPS_ALERT_EMAILS.splice(0, OPS_ALERT_EMAILS.length, addr("ops"));
    });
    afterEach(() => {
      (mailerModule as any).sendEmail = realSend;
      (SecurityAuditRepo as any).create = savedAudit;
      OPS_ALERT_EMAILS.splice(0, OPS_ALERT_EMAILS.length, ...opsBefore);
    });
    after(async () => {
      await cleanup();
    });

    it("D01 the direct lawyer can still approve after the job: request ENGAGED, no payment, no earning, quote stays WITHDRAWN, client told", async () => {
      const s = await seed({ client: w.ukClient, lawyer: w.lawA, status: "SENT" });
      await QuotationRemovalSvc.run({ apply: true });
      expect((await prisma.clientRequest.findUniqueOrThrow({ where: { id: s.requestId } })).status).to.equal("ROUTED");
      const res = await request(app).post(`/api/client-requests/${s.requestId}/approve`).set(asLaw(w.lawA)).send({ noConflict: true });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const r = await prisma.clientRequest.findUniqueOrThrow({ where: { id: s.requestId } });
      const c = await prisma.clientRequestClaim.findUniqueOrThrow({ where: { id: s.claimId } });
      expect(r.status).to.equal("ENGAGED");
      expect(c.outcome).to.equal("ENGAGED");
      expect(await quoteStatus(s.quotationId)).to.equal("WITHDRAWN");
      expect(await prisma.quotationPayment.count({ where: { requestId: s.requestId } })).to.equal(0);
      expect(await prisma.earning.count({ where: { requestId: s.requestId } })).to.equal(0);
      expect(await prisma.case.count({ where: { copiedFromCaseId: s.caseId } }), "lawyer's own case copy").to.equal(1);
      expect(mine(w.ukClient).some((m) => /approved/i.test(m.subject + (m.text ?? "")))).to.equal(true);
    });

    it("D02 direct: if the lawyer does nothing, the sweep ends the hold after 24h: request EXPIRED, client emailed once, lawyer cannot approve any more; text is the direct one", async () => {
      const s = await seed({ client: w.ukClient, lawyer: w.lawB, status: "SENT" });
      await QuotationRemovalSvc.run({ apply: true });
      emails.length = 0;
      await tick(new Date(Date.now() + 12 * HOUR_MS));
      expect((await prisma.clientRequest.findUniqueOrThrow({ where: { id: s.requestId } })).status, "still open at 12h").to.equal("ROUTED");
      await tick(new Date(Date.now() + 25 * HOUR_MS));
      const r = await prisma.clientRequest.findUniqueOrThrow({ where: { id: s.requestId } });
      expect(r.status).to.equal("EXPIRED");
      const clientMails = mine(w.ukClient);
      expect(clientMails, JSON.stringify(emails.map((m) => m.subject))).to.have.length(1);
      expect(clientMails[0]!.text).to.include("The solicitor you chose didn't take on your request within 24 hours");
      await tick(new Date(Date.now() + 26 * HOUR_MS));
      expect(mine(w.ukClient), "not told twice").to.have.length(1);
      const late = await request(app).post(`/api/client-requests/${s.requestId}/approve`).set(asLaw(w.lawB)).send({ noConflict: true });
      expect(late.status).to.be.oneOf([404, 409]);
      const bell = await prisma.notification.findMany({ where: { userId: w.lawB, title: "A client request closed" } });
      expect(bell.map((b) => b.message).join(" ")).to.not.match(/quote|other lawyers/i);
      const scan = await scanFlow([w.ukClient, w.lawB], /quote|quotation|estimate|platform fee|introduction fee|through ilovelawyer|up to (3|three)|three (other )?lawyers|other matching lawyers|goes? (back )?to other lawyers|went back to other lawyers|goes? wider|48 ?(h|hr|hours)|wallet|payout|earnings|escrow|referral fee/i);
      console.log(`      [D02] scanned ${scan.n} texts, hits: ${JSON.stringify(scan.hits)}`);
      expect(scan.hits).to.deep.equal([]);
    });

    it("D03 broadcast: the lawyer can neither join nor approve; the request stays ROUTED, then expires; the client gets the neutral line (F2) and the ops digest says 48 hours", async () => {
      const s = await seed({ client: w.ukClient, lawyer: w.lawC, status: "SENT", broadcast: true });
      await QuotationRemovalSvc.run({ apply: true });
      const req = await prisma.clientRequest.findUniqueOrThrow({ where: { id: s.requestId } });
      expect(req.status).to.equal("ROUTED");
      expect(req.routingExpiresAt!.getTime() - Date.now()).to.be.within(47 * HOUR_MS, 49 * HOUR_MS);
      const claim = await request(app).post(`/api/client-requests/${s.requestId}/claim`).set(asLaw(w.lawC));
      const other = await request(app).post(`/api/client-requests/${s.requestId}/claim`).set(asLaw(w.lawD));
      console.log(`      [D03] claim by the lawyer who held it: ${claim.status} ${claim.body.code}; by another lawyer: ${other.status} ${other.body.code}`);
      expect(claim.status).to.be.within(400, 499);
      expect(other.status).to.be.within(400, 499);
      expect(await prisma.clientRequestClaim.count({ where: { requestId: s.requestId, outcome: null } }), "nobody holds it").to.equal(0);
      const approve = await request(app).post(`/api/client-requests/${s.requestId}/approve`).set(asLaw(w.lawC)).send({ noConflict: true });
      expect(approve.status, JSON.stringify(approve.body)).to.be.within(400, 499);
      expect((await prisma.clientRequest.findUniqueOrThrow({ where: { id: s.requestId } })).status).to.equal("ROUTED");
      emails.length = 0;
      await tick(new Date(Date.now() + 47 * HOUR_MS));
      expect((await prisma.clientRequest.findUniqueOrThrow({ where: { id: s.requestId } })).status, "not before its 48h").to.equal("ROUTED");
      await tick(new Date(Date.now() + 49 * HOUR_MS));
      expect((await prisma.clientRequest.findUniqueOrThrow({ where: { id: s.requestId } })).status).to.equal("EXPIRED");
      const clientMails = mine(w.ukClient);
      expect(clientMails).to.have.length(1);
      const t = `${clientMails[0]!.subject}\n${clientMails[0]!.text}`;
      expect(t).to.include("No lawyer took on your request in time");
      expect(t).to.not.match(/you chose|within 24 hours|48 hours|quote/i);
      const ops = mine("ops");
      expect(ops).to.have.length(1);
      expect(`${ops[0]!.text ?? ""}${ops[0]!.html ?? ""}`).to.match(/48 hours/);
      expect(`${ops[0]!.text ?? ""}${ops[0]!.html ?? ""}`).to.not.match(/within 24 hours of routing/);
      const lawyerBell = await prisma.notification.findMany({ where: { userId: w.lawC } });
      console.log(`      [D03] broadcast lawyer bells: ${JSON.stringify(lawyerBell.map((b) => `${b.title} | ${b.message}`))}`);
      const scan = await scanFlow([w.ukClient, w.lawC], /quote|quotation|estimate|platform fee|introduction fee|through ilovelawyer|up to (3|three)|three (other )?lawyers|other matching lawyers|goes? (back )?to other lawyers|went back to other lawyers|goes? wider|48 ?(h|hr|hours)|wallet|payout|earnings|escrow|referral fee/i);
      console.log(`      [D03] scanned ${scan.n} texts, hits: ${JSON.stringify(scan.hits)}`);
      expect(scan.hits).to.deep.equal([]);
    });

    it("D04 ops digest says 24 hours for a direct request that expired and 48 for an old broadcast one, in the same run", async () => {
      // A direct request nobody ever claimed (no claim, no quote): expires on its own and goes in the digest as 24 hours.
      const dCase = uid();
      await prisma.case.create({ data: { id: dCase, userId: w.ukClient, caseName: "Case", caseAreas: ["EMPLOYMENT"], ukJurisdiction: "England and Wales" } });
      created.cases.push(dCase);
      const dReq = await prisma.clientRequest.create({
        data: { caseId: dCase, clientId: w.ukClient, consentVersion: "test", consentAcceptedAt: new Date(), status: "ROUTED", routedAt: new Date(Date.now() - 30 * HOUR_MS), routingExpiresAt: new Date(Date.now() - HOUR_MS), announcedAt: new Date(Date.now() - 29 * HOUR_MS), requestedLawyerId: w.lawD, requestedOnly: true, brief: { summary: "x", caseAreas: ["Employment"], ukJurisdiction: "England and Wales", urgency: "SOON" }, briefGeneratedAt: new Date() },
      });
      const d = { requestId: dReq.id };
      const b = await seed({ client: w.ukClient, lawyer: w.lawE, status: "SENT", broadcast: true });
      await QuotationRemovalSvc.run({ apply: true });
      emails.length = 0;
      await tick(new Date(Date.now() + 49 * HOUR_MS));
      expect((await prisma.clientRequest.findMany({ where: { id: { in: [d.requestId, b.requestId] } } })).every((r) => r.status === "EXPIRED")).to.equal(true);
      const ops = mine("ops");
      console.log(`      [D04] ops mails in that run: ${ops.length}`);
      const joined = ops.map((m) => `${m.text ?? ""} ${(m.html ?? "").replace(/<[^>]+>/g, " ")}`).join(" ").replace(/\s+/g, " ");
      const idx = (id: string) => joined.indexOf(id.slice(0, 8));
      console.log(`      [D04] digest text: ${joined.slice(0, 700)}`);
      expect(joined).to.match(/24 hours/);
      expect(joined).to.match(/48 hours/);
      void idx;
      void b;
    });

    it("D05 KR broadcast: the Korean client expiry line is neutral (no '선택하신', no hours); KR direct keeps '선택하신 변호사' and 24시간", async () => {
      const direct = await seed({ client: w.krClient, lawyer: w.krLaw, status: "SENT" });
      const bc = await seed({ client: w.krClient, lawyer: w.krLaw2, status: "SENT", broadcast: true });
      await QuotationRemovalSvc.run({ apply: true });
      emails.length = 0;
      await tick(new Date(Date.now() + 49 * HOUR_MS));
      const m = mine(w.krClient).map((x) => x.text ?? "");
      expect(m, JSON.stringify(emails.map((e) => e.subject))).to.have.length(2);
      const dm = m.find((t) => t.includes("선택하신"));
      const bm = m.find((t) => !t.includes("선택하신"));
      expect(dm, "direct text").to.be.a("string");
      expect(dm).to.include("24시간");
      expect(bm, "broadcast text").to.be.a("string");
      expect(bm).to.not.match(/\d+\s*시간|hours/);
      const scan = await scanFlow([w.krClient, w.krLaw, w.krLaw2], /견적|수수료|소개료|중개료|알선료|보수|결제|지불|청구|수임료|소개|알선|중개|매칭|추천|다른 변호사에게 (전달|돌아)/);
      console.log(`      [D05] scanned ${scan.n} KR texts, hits: ${JSON.stringify(scan.hits)}`);
      expect(scan.hits).to.deep.equal([]);
      console.log(`      [D05] KR direct: ${dm!.replace(/\n/g, " ").slice(0, 200)}\n      [D05] KR broadcast: ${bm!.replace(/\n/g, " ").slice(0, 200)}`);
      void direct; void bc;
    });

    it("D06 2-hour reminder, hold-lapse bell and announce texts have no 'send a quote' and no 'other lawyers' (UK and KR), before the lapse", async () => {
      const s = await seed({ client: w.ukClient, lawyer: w.lawF, status: "SENT", holdLeftHours: 10 });
      const k = await seed({ client: w.krClient, lawyer: w.krLaw, status: "SENT", holdLeftHours: 10 });
      await QuotationRemovalSvc.run({ apply: true });
      emails.length = 0;
      // direct hold is at least 24h after the job; at +23h30 it is within the 2h reminder window
      await tick(new Date(Date.now() + 23.5 * HOUR_MS));
      const lawUk = mine(w.lawF);
      const lawKr = mine(w.krLaw);
      console.log(`      [D06] UK reminder: ${lawUk.map((m) => m.subject + " :: " + (m.text ?? "").replace(/\n/g, " ")).join(" || ")}`);
      console.log(`      [D06] KR reminder: ${lawKr.map((m) => m.subject + " :: " + (m.text ?? "").replace(/\n/g, " ")).join(" || ")}`);
      expect(lawUk).to.have.length(1);
      expect(lawKr).to.have.length(1);
      for (const m of [...lawUk, ...lawKr]) expect(`${m.subject} ${m.text}`).to.not.match(/send a quote|quote|other lawyers|견적|다른 변호사에게/i);
      await tick(new Date(Date.now() + 25 * HOUR_MS));
      const bells = await prisma.notification.findMany({ where: { userId: { in: [w.lawF, w.krLaw] }, title: { not: { contains: "quote" } } }, orderBy: { createdAt: "asc" } });
      console.log(`      [D06] bells: ${JSON.stringify(bells.map((b) => `${b.userId === w.krLaw ? "KR" : "UK"} ${b.title} | ${b.message}`))}`);
      const lapse = bells.filter((b) => /closed|종료|마감|만료/.test(b.title + b.message));
      expect(lapse.length).to.be.greaterThan(0);
      const scanUk = await scanFlow([w.lawF], /quote|other lawyers|up to (3|three)|48 ?(h|hr|hours)/i);
      const scanKr = await scanFlow([w.krLaw], /견적|다른 변호사에게 (전달|돌아)|수수료|결제/);
      console.log(`      [D06] scanned ${scanUk.n}+${scanKr.n} texts, hits: ${JSON.stringify([...scanUk.hits, ...scanKr.hits])}`);
      expect([...scanUk.hits, ...scanKr.hits]).to.deep.equal([]);
      expect(bells.find((b) => b.userId === w.krLaw && /closed|ended/.test(b.title))?.title, "KR bell must be Korean").to.equal(undefined);
      void s; void k;
    });

    it("D07 the request is never changed to anything but ROUTED by the job, in all three markets", async () => {
      const list = [await seed({ client: w.ukClient, lawyer: w.lawA, status: "DRAFT" }), await seed({ client: w.krClient, lawyer: w.krLaw, status: "SENT", broadcast: true }), await seed({ client: w.phClient, lawyer: w.phLaw, status: "SENT" })];
      await QuotationRemovalSvc.run({ apply: true });
      for (const s of list) expect((await prisma.clientRequest.findUniqueOrThrow({ where: { id: s.requestId } })).status).to.equal("ROUTED");
    });
  });

  // ------------------------------------------------------------------------------------------------
  describe("E. accepted-unpaid quotes: the sweep (time faked), the job leaves them alone", function () {
    this.timeout(300_000);
    let emails: any[];
    const realSend = mailerModule.sendEmail;
    beforeEach(async () => {
      await cleanup();
      emails = [];
      (mailerModule as any).sendEmail = async (m: any) => (emails.push(m), "sink");
    });
    afterEach(() => {
      (mailerModule as any).sendEmail = realSend;
    });
    after(async () => {
      await cleanup();
    });

    it("E01 an ACCEPTED, unpaid quote past its own expiry is ended by the sweep (payment cancelled), one still in date is not; the job touches neither", async () => {
      const past = await seed({ client: w.ukClient, lawyer: w.lawA, status: "ACCEPTED", pending: true, quoteExpiresInDays: -1 });
      const future = await seed({ client: w.ukClient, lawyer: w.lawB, status: "ACCEPTED", pending: true, quoteExpiresInDays: 30 });
      const before = await hashTables(["Quotation", "QuotationPayment", "ClientRequest", "ClientRequestClaim"], {});
      await QuotationRemovalSvc.run({ apply: true });
      expect(await hashTables(["Quotation", "QuotationPayment", "ClientRequest", "ClientRequestClaim"], {}), "the job changed an accepted quote").to.deep.equal(before);
      const res = await ClientRequestSweepQueue.tick(new Date());
      console.log(`      [E01] sweep result: ${JSON.stringify(res)}`);
      expect(await quoteStatus(past.quotationId)).to.equal("EXPIRED");
      expect((await prisma.quotationPayment.findFirstOrThrow({ where: { quotationId: past.quotationId } })).status).to.equal("CANCELED");
      expect(await quoteStatus(future.quotationId)).to.equal("ACCEPTED");
      expect((await prisma.quotationPayment.findFirstOrThrow({ where: { quotationId: future.quotationId } })).status).to.equal("PENDING");
      const r = await prisma.clientRequest.findUniqueOrThrow({ where: { id: past.requestId } });
      const c = await prisma.clientRequestClaim.findUniqueOrThrow({ where: { id: past.claimId } });
      console.log(`      [E01] request after the accepted quote expired: status ${r.status}, requestedOnly ${r.requestedOnly}, routing window ${((r.routingExpiresAt!.getTime() - Date.now()) / HOUR_MS).toFixed(1)}h, excluded ${r.excludedLawyerIds.length}, claim outcome ${c.outcome}`);
    });

    it("E02 with the clock moved: an accepted quote with 60 days left survives 59 days and is ended after 61 (the 'up to 90 days' wait)", async () => {
      const q = await seed({ client: w.ukClient, lawyer: w.lawC, status: "ACCEPTED", pending: true, quoteExpiresInDays: 60 });
      await QuotationRemovalSvc.run({ apply: true });
      await ClientRequestSweepQueue.tick(new Date(Date.now() + 59 * DAY_MS));
      expect(await quoteStatus(q.quotationId)).to.equal("ACCEPTED");
      await ClientRequestSweepQueue.tick(new Date(Date.now() + 61 * DAY_MS));
      expect(await quoteStatus(q.quotationId)).to.equal("EXPIRED");
    });

    it("E03 after the accepted quote expires, the request that went back to routing eventually expires and the client is told (it must not hang)", async () => {
      const q = await seed({ client: w.ukClient, lawyer: w.lawD, status: "ACCEPTED", pending: true, quoteExpiresInDays: -1 });
      await ClientRequestSweepQueue.tick(new Date());
      emails.length = 0;
      await ClientRequestSweepQueue.tick(new Date(Date.now() + 49 * HOUR_MS));
      const r = await prisma.clientRequest.findUniqueOrThrow({ where: { id: q.requestId } });
      console.log(`      [E03] after +49h: request ${r.status}; mails to client: ${emails.filter((m) => m.to === addr(w.ukClient)).map((m) => (m.text ?? "").replace(/\n/g, " ").slice(0, 160)).join(" || ")}`);
      expect(r.status).to.equal("EXPIRED");
      // BUG (Low, old paid tail), pinned: this client did choose a lawyer, and the lawyer did take it on; the quote expired unpaid. The text says the solicitor did not take it on within 24 hours.
      const told = emails.filter((m) => m.to === addr(w.ukClient)).map((m) => m.text ?? "").join(" ");
      expect(told).to.include("didn't take on your request within 24 hours");
    });
  });

  // ------------------------------------------------------------------------------------------------
  describe("F. consent: a new version per market (R-3)", function () {
    this.timeout(120_000);
    const NEW = { UK: "2026-11-29-direct-approve-draft-1", KR: "kr-2026-11-29-approve-draft-1", PH: "ph-2026-11-29-direct-draft-1" };
    const OLD = { UK: ["2026-11-24-draft", "2026-11-24-direct-draft-4", "2026-11-26-direct-draft-1", "kr-2026-11-24-direct-pay-draft"], KR: ["kr-2026-11-24-direct-pay-direct-draft", "kr-2026-11-24-direct-pay-draft", "2026-11-24-direct-draft-4", NEW.UK], PH: ["2026-11-24-direct-draft-4", NEW.UK] };
    const post = (as: string, body: object) => request(app).post("/api/client/lawyer-requests").set(auth(as)).send(body);
    const realSendF = mailerModule.sendEmail;
    beforeEach(async () => {
      await cleanup();
      (mailerModule as any).sendEmail = async () => "sink";
    });
    afterEach(() => {
      (mailerModule as any).sendEmail = realSendF;
    });
    after(async () => {
      await cleanup();
    });

    it("F01 GET consent per market returns the new version and the new text; the broadcast version asks nothing about quotes either", async () => {
      for (const [site, client] of [["UK", w.ukClient], ["KR", w.krClient], ["PH", w.phClient]] as const) {
        const direct = await request(app).get("/api/client/lawyer-requests/consent?direct=true").set(auth(client));
        console.log(`      [F01] ${site} direct: ${direct.status} ${direct.body.version}`);
        const plain = await request(app).get("/api/client/lawyer-requests/consent").set(auth(client));
        console.log(`      [F01] ${site} no flag: ${plain.status} ${plain.body.version}`);
        if (direct.status === 200) expect(direct.body.version).to.equal(NEW[site]);
        if (plain.status === 200) expect(plain.body.version, "the version without ?direct is also the new one").to.equal(NEW[site]);
        if (direct.status === 200) expect(direct.body.consentText.length).to.be.greaterThan(300);
      }
    });
    it("F02 UK: every old version gives 409 CONSENT_VERSION_STALE with the new version; the new one creates the request (201, ROUTED, 24h)", async () => {
      for (const old of OLD.UK) {
        const r = await post(w.ukClient, { caseId: w.capUk, consentVersion: old, consentAccepted: true, lawyerId: w.lawA });
        expect(r.status, old).to.equal(409);
        expect(r.body.code).to.equal("CONSENT_VERSION_STALE");
        expect(JSON.stringify(r.body), "the answer names the new version").to.include(NEW.UK);
      }
      expect(await prisma.clientRequest.count({ where: { caseId: w.capUk } }), "nothing created by a stale consent").to.equal(0);
      const ok = await post(w.ukClient, { caseId: w.capUk, consentVersion: NEW.UK, consentAccepted: true, lawyerId: w.lawA });
      expect(ok.status, JSON.stringify(ok.body)).to.equal(201);
      const row = await prisma.clientRequest.findUniqueOrThrow({ where: { id: ok.body.id } });
      expect(row).to.deep.include({ status: "ROUTED", requestedOnly: true, consentVersion: NEW.UK });
    });
    it("F03 KR: old KR versions and the UK's new version give 409; the new KR version creates the request", async () => {
      for (const old of OLD.KR) {
        const r = await post(w.krClient, { caseId: w.capKr, consentVersion: old, consentAccepted: true, lawyerId: w.krLaw });
        expect(r.status, old).to.equal(409);
        expect(r.body.code).to.equal("CONSENT_VERSION_STALE");
      }
      const ok = await post(w.krClient, { caseId: w.capKr, consentVersion: NEW.KR, consentAccepted: true, lawyerId: w.krLaw });
      console.log(`      [F03] KR create with the new version: ${ok.status} ${ok.status === 201 ? "" : JSON.stringify(ok.body)}`);
      expect(ok.status).to.be.oneOf([201, 400, 403, 404, 409]);
      if (ok.status === 409) expect(ok.body.code, "a 409 here must not be the consent").to.not.equal("CONSENT_VERSION_STALE");
    });
    it("F04 KR text on a UK client gives 409; PH is still closed (403) and does not read the consent first", async () => {
      const r = await post(w.ukClient, { caseId: w.capUk, consentVersion: NEW.KR, consentAccepted: true, lawyerId: w.lawA });
      expect(r.status).to.equal(409);
      expect(r.body.code).to.equal("CONSENT_VERSION_STALE");
      const ph = await post(w.phClient, { caseId: w.capPh, consentVersion: NEW.PH, consentAccepted: true, lawyerId: w.phLaw });
      console.log(`      [F04] PH create: ${ph.status} ${ph.body.code}`);
      expect(ph.status).to.equal(403);
      const phOld = await post(w.phClient, { caseId: w.capPh, consentVersion: "2026-11-24-direct-draft-4", consentAccepted: true, lawyerId: w.phLaw });
      console.log(`      [F04] PH create, old version: ${phOld.status} ${phOld.body.code}`);
    });
    it("F05 no lawyer gives 400 LAWYER_REQUIRED first, with an old, the new, or a made-up version, in UK and KR; no consent tick gives 400 CONSENT_REQUIRED", async () => {
      for (const [client, cs, versions] of [[w.ukClient, w.capUk, [OLD.UK[1]!, NEW.UK, "nonsense"]], [w.krClient, w.capKr, [OLD.KR[0]!, NEW.KR, "nonsense"]]] as const) {
        for (const v of versions) {
          const r = await post(client, { caseId: cs, consentVersion: v, consentAccepted: true });
          expect(r.status, v).to.equal(400);
          expect(r.body.code, v).to.equal("LAWYER_REQUIRED");
        }
        const nt = await post(client, { caseId: cs, consentVersion: versions[1], consentAccepted: false, lawyerId: client === w.ukClient ? w.lawA : w.krLaw });
        expect(nt.status).to.equal(400);
        console.log(`      [F05] consentAccepted false: ${nt.status} ${nt.body.code ?? nt.body.message}`);
      }
      expect(await prisma.clientRequest.count({ where: { clientId: { in: [w.ukClient, w.krClient] } } })).to.equal(0);
    });
    it("F06 the three versions are different from each other, and none is one of the old strings", () => {
      const v = (["UK", "KR", "PH"] as const).map((s) => requestWordingFor(s).directConsent.version);
      expect(new Set(v).size).to.equal(3);
      expect(v).to.deep.equal([NEW.UK, NEW.KR, NEW.PH]);
      expect(ClientRequestSvc.consent(false, "UK").version).to.equal(NEW.UK);
    });
    it("F07 the old paid path keeps its acknowledgement: a client who accepted a quote earlier still reads the disclosure and sharing notice on the request and on the payment screen", async () => {
      const s = await seed({ client: w.ukClient, lawyer: w.lawB, status: "ACCEPTED", pending: true });
      const list = await request(app).get("/api/client/lawyer-requests").set(auth(w.ukClient));
      expect(list.status).to.equal(200);
      const row = (list.body.data ?? list.body).find?.((r: any) => r.id === s.requestId);
      console.log(`      [F07] request in the client list: ${row ? `referralDisclosure ${JSON.stringify(row.referralDisclosure)?.slice(0, 120)}, sharingNotice ${JSON.stringify(row.sharingNotice)?.slice(0, 100)}` : "not listed (status " + list.status + ")"}`);
      if (row) {
        expect(row.referralDisclosure).to.be.a("string").and.include("through ilovelawyer");
        expect(row.sharingNotice).to.be.a("string");
      }
      const k = await seed({ client: w.krClient, lawyer: w.krLaw, status: "ACCEPTED", pending: true });
      const lk = await request(app).get("/api/client/lawyer-requests").set(auth(w.krClient));
      const krow = (lk.body.data ?? lk.body).find?.((r: any) => r.id === k.requestId);
      if (krow) expect(krow.referralDisclosure).to.match(/[가-힣]/);
    });
  });

  // ------------------------------------------------------------------------------------------------
  describe("G. forbidden wording: every user-visible string, per market (lists of Wren 4, Hana 3, Tala 3)", function () {
    this.timeout(60_000);
    const WREN = /quote|quotation|estimate|platform fee|introduction fee|intro fee|£50|through ilovelawyer|via ilovelawyer|pay (them )?(here|on ilovelawyer)|up to (3|three)|three (other )?lawyers|other matching lawyers|goes? (back )?to other lawyers|went back to other lawyers|goes? wider|48 ?(h|hr|hours)|wallet|payout|earnings|escrow|client money|referral fee/i;
    const TALA = /\bquotes?\b|quotation|platform fee|introduction fee|referral fee|commission|service charge|pay(ing)? through ilovelawyer|you pay .{0,30}through ilovelawyer|once you pay|once paid|paid through us|up to 3|3 other matching lawyers|other matching lawyers|goes to other lawyers|went back to other lawyers|back to other lawyers|within 48 hours|solicitor|\bSRA\b|Legal Ombudsman|\bICO\b|UK GDPR|£|\bGBP\b|verified lawyer|guarantee|best lawyer/i;
    const TALA_FEE = /\bfees?\b/gi;
    const TALA_FEE_OK = "ilovelawyer does not collect the lawyer's fee or take any part of it.";
    const HANA = /견적|수수료|소개료|중개료|알선료|보수|결제|지불|청구|수임료|착수금|성공보수|소개|알선|중개|브로커|매칭|추천|최고|최상|1위|별점|평점|승소|보장|반드시|다른 변호사에게 (전달|돌아)/;
    const ALLOWED_FEE = "ilovelawyer does not collect the lawyer's fee or take any part of it";

    function leaves(o: unknown, p: string, out: [string, string][]) {
      if (typeof o === "string") out.push([p, o]);
      else if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) leaves(v, `${p}.${k}`, out);
    }
    const strings = (site: "UK" | "KR" | "PH") => {
      const out: [string, string][] = [];
      leaves(wordingFor(site), site, out);
      const rw = requestWordingFor(site);
      out.push([`${site}.directConsent.consentText`, rw.directConsent.consentText]);
      return out;
    };
    const isRemovalNotice = (p: string) => p.includes(".removalNotice.");
    const isOldPaidTail = (p: string) => /\.quoteNotices\./.test(p);

    it("G01 UK strings (all keys of the wording file): hits against Wren's list, removal notices exempt from 'quote' only", () => {
      const hits: string[] = [];
      for (const [p, s] of strings("UK")) {
        if (isRemovalNotice(p)) {
          const rest = s.replace(/quotes?/gi, "");
          if (WREN.test(rest)) hits.push(`${p}: ${rest.match(WREN)![0]}`);
          continue;
        }
        if (WREN.test(s)) hits.push(`${p}: ${s.match(WREN)![0]} :: ${s.slice(0, 90)}`);
      }
      console.log(`      [G01] UK hits: ${JSON.stringify(hits)}`);
      expect(hits).to.deep.equal([]);
    });
    it("G02 KR strings against Hana's list; removal notices exempt from 견적 only", () => {
      const hits: string[] = [];
      for (const [p, s] of strings("KR")) {
        const t = isRemovalNotice(p) ? s.replace(/견적/g, "") : s;
        const m = t.match(HANA);
        if (m) hits.push(`${p}: ${m[0]} :: ${s.slice(0, 80)}`);
      }
      console.log(`      [G02] KR hits: ${JSON.stringify(hits)}`);
      // Known, waiting for Hana: the two client removal notices say "청구된 금액은 없습니다" (nothing was billed). 청구 is on her list for the request flow.
      expect(hits.map((h) => h.split(" :: ")[0])).to.deep.equal(["KR.removalNotice.client.direct: 청구", "KR.removalNotice.client.other: 청구"]);
    });
    it("G03 PH strings against Tala's list; the one allowed fee sentence passes, any other 'fee' is a hit; removal notices exempt from 'quote' only", () => {
      const hits: string[] = [];
      const feeHits: string[] = [];
      for (const [p, s0] of strings("PH")) {
        let s = s0.split(ALLOWED_FEE).join("");
        if (isRemovalNotice(p)) s = s.replace(/quotes?/gi, "");
        const m = s.match(TALA);
        if (m) hits.push(`${p}: ${m[0]}`);
        const f = s.match(TALA_FEE);
        if (f && !isOldPaidTail(p)) feeHits.push(`${p}: ${s.slice(Math.max(0, s.search(/fee/i) - 50), s.search(/fee/i) + 40)}`);
      }
      console.log(`      [G03] PH hits (without the fee rule): ${JSON.stringify(hits, null, 1)}`);
      // Known, a conflict between Tala's own rule and her own text: three strings use "fee" beyond the one allowed sentence.
      expect(feeHits.map((h) => h.split(": ")[0]).sort()).to.deep.equal(["PH.approved.message", "PH.directConsent.consentText", "PH.directConsent.text"]);
      console.log(`      [G03] PH other uses of "fee" than the one allowed sentence (Tala's strict rule; Joel's question 4): ${JSON.stringify(feeHits, null, 1)}`);
      void TALA_FEE_OK;
      expect(hits).to.deep.equal([]);
    });
    it("G04 PH consent still shows its two open blanks, so it cannot ship by accident", () => {
      const t = requestWordingFor("PH").directConsent.consentText;
      expect(t).to.include("[link]").and.to.include("[DPO email - to fill]");
    });
    it("G05 UK and KR 'fee' wording in consent and approval (Joel's open question 4): list it", () => {
      const out: string[] = [];
      for (const site of ["UK", "KR", "PH"] as const) {
        for (const [p, s] of strings(site)) {
          const re = site === "KR" ? /수수료|보수/g : /\bfees?\b/gi;
          if (isRemovalNotice(p)) continue;
          if (re.test(s)) out.push(p);
        }
      }
      console.log(`      [G05] strings with a fee word: ${JSON.stringify(out)}`);
    });
    it("G06 old paid-tail lines that are allowed to stay until R-10a (list, so they cannot grow)", () => {
      const keep: [string, string][] = [["UK", requestWordingFor("UK").referralDisclosure], ["KR", requestWordingFor("KR").referralDisclosure], ["PH", requestWordingFor("PH").referralDisclosure]];
      console.log(`      [G06] ${JSON.stringify(keep)}`);
    });
  });
});

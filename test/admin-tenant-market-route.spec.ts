import { randomUUID } from "crypto";
import { expect } from "chai";
import request from "supertest";
import JSZip from "jszip";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";
import { TENANT_CODES, TenantCode } from "../src/types/tenant-code";

describe("tenant-scoped Admin", function () {
  this.timeout(30000);
  const marker = randomUUID();
  const admin = randomUUID();
  const fixture = new Map<TenantCode, { user: string; exit: string; caseId: string; payment: string; tenantId: string }>();
  const auth = () => ({ Authorization: `Bearer ${loginToken(admin, false).accessToken}` });
  const path = (site: string, suffix: string) => `/api/admin/tenants/${site}/${suffix}`;
  before(async () => {
    await prisma.user.create({ data: { id: admin, username: admin, email: `${admin}@example.com`, role: "ADMIN" } });
    for (const code of TENANT_CODES) {
      const tenant = await prisma.tenant.upsert({ where: { code }, update: {}, create: { code, name: code } });
      const user = randomUUID();
      await prisma.user.create({ data: { id: user, username: user, email: `${code}-${marker}@example.com`, tenantId: tenant.id } });
      const matter = await prisma.case.create({ data: { userId: user, caseName: marker } });
      const inquiry = await prisma.clientRequest.create({ data: { caseId: matter.id, clientId: user, consentVersion: "fixture", consentAcceptedAt: new Date() } });
      const exit = await prisma.lawyerExit.create({ data: { caseId: matter.id, requestId: inquiry.id, clientId: user, lawyerId: user, reason: "CAPACITY", workDone: false, status: "AWAITING_REVIEW" } });
      const payment = await prisma.clientPayment.create({ data: { caseId: matter.id, userId: user, kind: "TOP_UP", amountMinor: 1200, currency: "GBP", provider: "DUMMY", credits: 2, status: "SUCCEEDED" } });
      fixture.set(code, { tenantId: tenant.id, user, exit: exit.id, caseId: matter.id, payment: payment.id });
    }
  });
  after(async () => {
    const made = [...fixture.values()];
    await prisma.lawyerExit.deleteMany({ where: { id: { in: made.map((f) => f.exit) } } });
    await prisma.case.deleteMany({ where: { id: { in: made.map((f) => f.caseId) } } });
    await prisma.user.deleteMany({ where: { id: { in: [admin, ...made.map((f) => f.user)] } } });
  });
  for (const site of TENANT_CODES) it(`uses ${site} ownership for search, totals, settings, exits and billing`, async () => {
    const here = fixture.get(site)!;
    const users = await request(app).get(path(site, "users")).query({ q: marker }).set(auth()).expect(200);
    expect(users.body.total).to.equal(1);
    expect(users.body.data.map((u: { id: string }) => u.id)).to.deep.equal([here.user]);
    const settings = await request(app).get(path(site, "settings")).set(auth()).expect(200);
    expect(settings.body.tenants.map((t: { code: string }) => t.code)).to.deep.equal([site]);
    const exits = await request(app).get(path(site, "lawyer-exits")).set(auth()).expect(200);
    const ids = exits.body.data.map((row: { id: string }) => row.id);
    expect(ids).to.include(here.exit);
    for (const [other, f] of fixture) if (other !== site) expect(ids).not.to.include(f.exit);
    await request(app).get(path(site, `billing/${here.payment}`)).set(auth()).expect(200);
  });
  it("rejects a stale PH decision, PH user mutation, refund, export and conflicting setting under KR", async () => {
    const ph = fixture.get("PH")!;
    for (const suffix of [`lawyer-exits/${ph.exit}/decide`, `users/${ph.user}/block`, `users/${ph.user}/export`, `billing/${ph.payment}/refund`]) {
      await request(app).post(path("KR", suffix)).set(auth()).send({}).expect(404);
    }
    await request(app).patch(path("KR", "settings/tenants/PH")).set(auth()).send({ autoApproveSignups: true }).expect(404);
    await request(app).get(path("KR", "lawyer-verifications?site=PH")).set(auth()).expect(400);
    expect((await prisma.lawyerExit.findUniqueOrThrow({ where: { id: ph.exit } })).status).to.equal("AWAITING_REVIEW");
  });
  it("keeps recorded financial ownership after account reassignment", async () => {
    const ph = fixture.get("PH")!;
    await prisma.user.update({ where: { id: ph.user }, data: { tenantId: fixture.get("UK")!.tenantId } });
    await request(app).get(path("PH", `billing/${ph.payment}`)).set(auth()).expect(200);
    const receipt = await request(app).get(path("PH", `billing/clients/${ph.user}`)).set(auth()).expect(200);
    expect(receipt.body.payments.rows.map((p: { id: string }) => p.id)).to.deep.equal([ph.payment]);
    expect(receipt.body.payments.rows[0].case).to.equal(null);
    expect(receipt.body.cases).to.have.length(0);
    const current = await request(app).get(path("UK", `billing/clients/${ph.user}`)).set(auth()).expect(200);
    expect(current.body.payments.rows).to.have.length(0);
    await request(app).get(path("UK", `billing/${ph.payment}`)).set(auth()).expect(404);
  });

  it("withholds a pooled wallet with an unverified earning and rejects the PH law corpus in KR and UK", async () => {
    const owner = fixture.get("KR")!.user;
    const wallet = await prisma.wallet.create({ data: { ownerType: "USER", ownerId: owner } });
    try {
      const wallets = async () => (await request(app).get(path("KR", "wallets")).set(auth()).expect(200))
        .body.data.map((w: { id: string }) => w.id);
      expect(await wallets()).to.include(wallet.id);
      await prisma.earning.create({ data: { walletId: wallet.id, lawyerId: owner, paymentId: randomUUID(),
        requestId: randomUUID(), quotationId: randomUUID(), currency: "KRW", grossMinor: 100, netMinor: 100, platformFeeMinor: 0 } });
      expect(await wallets()).not.to.include(wallet.id);
      for (const code of ["KR","UK"]) await request(app).get(path(code, "law/search")).set(auth()).expect(404);
    } finally {
      await prisma.earning.deleteMany({ where: { walletId: wallet.id } });
      await prisma.wallet.delete({ where: { id: wallet.id } });
    }
  });

  it("includes corroborated historical audit entries and excludes actor-only market hints", async () => {
    const [verified, actorOnly] = await Promise.all([0, 1].map(() => prisma.securityAuditEvent.create({
      data: { action: "org.updated", tenantCode: "PH", actorId: admin },
    })));
    await prisma.securityAuditHistoricalMarket.create({ data: { eventId: verified.id, code: "PH" } });
    for (const code of TENANT_CODES) {
      const res = await request(app).get(path(code, "audit-log")).query({ actorId: admin }).set(auth()).expect(200);
      const ids = res.body.events.map((e: { id: string }) => e.id);
      expect(ids.includes(verified.id)).to.equal(code === "PH");
      expect(ids.includes(actorOnly.id)).to.equal(false);
    }
  });

  it("exports owned KR cases and withholds the same account's PH organization matter", async () => {
    const kr = fixture.get("KR")!;
    const org = await prisma.organization.create({ data: { name: marker, slug: marker, createdById: kr.user, tenantId: fixture.get("PH")!.tenantId } });
    const foreign = await prisma.case.create({ data: { userId: kr.user, organizationId: org.id, caseName: `foreign-${marker}` } });
    try {
      await prisma.organizationMember.create({ data: { userId: kr.user, organizationId: org.id, role: "OWNER" } });
      const response = await request(app).post(path("KR", `users/${kr.user}/export`)).set(auth()).send({ identityVerified: true })
        .buffer(true).parse((res, done) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => done(null, Buffer.concat(chunks)));
        }).expect(200);
      const archive = await JSZip.loadAsync(response.body);
      const content = await archive.file("data.json")!.async("string");
      expect(content).to.include(kr.caseId);
      expect(content).not.to.include(foreign.id);
      expect(content).not.to.include(org.id);
      await request(app).post(path("KR", `users/${kr.user}/block`)).set(auth()).expect(409);
    } finally {
      await prisma.case.delete({ where: { id: foreign.id } });
      await prisma.organization.delete({ where: { id: org.id } });
    }
  });
});

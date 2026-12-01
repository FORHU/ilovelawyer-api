import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { describe, it } from "mocha";
import prisma from "../src/lib/prisma";
import { purgeAccount } from "../src/repositories/account-purge.repository";
import { financialRetentionCutoff, pruneFinancialArchive } from "../src/services/financial-retention.service";

// Supply an explicitly named, dedicated localhost fixture. Expiry scans the entire archive.
const database = new URL(process.env.DATABASE_URL || "postgresql://localhost/disabled");
const local = ["localhost", "127.0.0.1"].includes(database.hostname) && /^\/qa_715_[a-z0-9_]+$/.test(database.pathname);

describe("financial retention periods", () => {
  it("holds unspecified or invalid periods and treats leap years conservatively", () => {
    const now = new Date("2032-02-29T00:00:00Z");
    assert.equal(financialRetentionCutoff("UK", now, {})?.toISOString(), "2026-02-28T00:00:00.000Z");
    assert.equal(financialRetentionCutoff("KR", now, {})?.getUTCFullYear(), 2027);
    assert.equal(financialRetentionCutoff("PH", now, {}), null);
    assert.equal(financialRetentionCutoff("PH", now, { FINANCIAL_RETENTION_YEARS_PH: "5" }), null);
    assert.equal(financialRetentionCutoff("KR", now, { FINANCIAL_RETENTION_YEARS_KR: "-1" }), null);
  });
});

(local ? describe : describe.skip)("account purge in a disposable database", () => {
  const previousPhPeriod = process.env.FINANCIAL_RETENTION_YEARS_PH;
  before(() => { process.env.FINANCIAL_RETENTION_YEARS_PH = "5"; });
  after(() => {
    if (previousPhPeriod === undefined) delete process.env.FINANCIAL_RETENTION_YEARS_PH;
    else process.env.FINANCIAL_RETENTION_YEARS_PH = previousPhPeriod;
  });

  for (const market of ["UK", "KR", "PH"] as const) {
    it(`erases personal content, keeps accounting and respects the ${market} archive period`, async () => {
      const suffix = randomUUID();
      const tenant = await prisma.tenant.upsert({ where: { code: market }, create: { code: market, name: market }, update: {} });
      const user = await prisma.user.create({ data: { username: suffix, email: `${suffix}@fixture.invalid`, tenantId: tenant.id } });
      const userId = user.id;
      const organization = await prisma.organization.create({ data: { createdById: userId, tenantId: tenant.id, isPersonal: true, name: "Fixture", slug: suffix } });
      const workspace = { userId, organizationId: organization.id };
      const matter = await prisma.case.create({ data: { ...workspace, caseName: "Fixture matter" } });
      const caseId = matter.id;
      const consultation = await prisma.consultation.create({ data: { ...workspace, caseId } });
      const message = await prisma.message.create({ data: { consultationId: consultation.id, role: "user", content: "Fixture" } });
      const files = await Promise.all([0, 1, 2].map(() => prisma.file.create({ data: {} })));
      const doc = await prisma.document.create({ data: { ...workspace, caseId, fileId: files[0].id, name: "Fixture" } });
      const audio = await prisma.transcription.create({ data: { ...workspace, caseId, audioFileId: files[1].id } });
      const brief = await prisma.caseBriefExport.create({ data: { userId, caseId, format: "pdf", fileId: files[2].id } });
      const lawyer = await prisma.user.create({ data: { username: `lawyer-${suffix}`, email: `lawyer-${suffix}@fixture.invalid`, role: "LAWYER" } });
      const copy = await prisma.case.create({ data: { userId: lawyer.id, caseName: "Lawyer copy", copiedFromCaseId: caseId } });
      const shared = await prisma.file.create({ data: {} });
      await prisma.caseBriefExport.createMany({ data: [
        { userId, caseId, format: "pdf", fileId: shared.id },
        { userId: lawyer.id, caseId: copy.id, format: "pdf", fileId: shared.id },
      ] });
      const currency = { PH: "PHP", UK: "GBP", KR: "KRW" }[market];
      const payment = await prisma.clientPayment.create({ data: { userId, caseId, kind: "CASE", provider: "fixture", currency, amountMinor: 500, credits: 1, status: "SUCCEEDED" } });
      const refund = await prisma.clientRefund.create({ data: { paymentId: payment.id, amountMinor: 100, currency, reason: user.email, status: "SUCCEEDED" } });
      const topUp = await prisma.accountAiTopUp.create({ data: { userId, topUpAmountUsd: 10, feeAmountUsd: 1, totalChargedUsd: 11, provider: "fixture", status: "SUCCEEDED" } });
      const plan = await prisma.paymentPlan.create({ data: { tenantId: tenant.id, code: suffix, name: "Fixture", feeUsd: 1, includedAllowanceUsd: 1 } });
      const sub = await prisma.paymentPlanSubscription.create({ data: { userId, paymentPlanId: plan.id, provider: "fixture", lastPeriodInvoiceId: suffix, status: "CANCELED" } });
      assert.equal(await purgeAccount(userId, new Date()), false);
      assert.equal(await prisma.case.count({ where: { id: caseId } }), 1);
      await prisma.user.update({ where: { id: userId }, data: { deletionRequestedAt: new Date(0) } });
      assert.equal(await purgeAccount(userId, market === "UK" ? undefined : new Date()), true);
      assert.equal(await purgeAccount(userId), false);
      assert.deepEqual(await Promise.all([
        prisma.case.count({ where: { id: caseId } }), prisma.document.count({ where: { id: doc.id } }),
        prisma.transcription.count({ where: { id: audio.id } }), prisma.consultation.count({ where: { id: consultation.id } }),
        prisma.caseBriefExport.count({ where: { id: brief.id } }), prisma.message.count({ where: { id: message.id } }),
      ]), [0, 0, 0, 0, 0, 0]);
      assert.equal(await prisma.file.count({ where: { id: { in: files.map(f => f.id) }, fileStatus: "FOR_DELETION" } }), 3);
      assert.equal((await prisma.file.findUniqueOrThrow({ where: { id: shared.id } })).fileStatus, "ACTIVE");
      assert.equal(await prisma.caseBriefExport.count({ where: { caseId: copy.id, fileId: shared.id } }), 1);
      const archived = await prisma.clientPayment.findUniqueOrThrow({ where: { id: payment.id }, include: { refunds: true } });
      assert.deepEqual([archived.userId, archived.caseId, archived.retentionMarket, archived.amountMinor, archived.currency], [null, null, market, 500, currency]);
      assert.deepEqual([archived.refunds[0].id, archived.refunds[0].reason, archived.refunds[0].amountMinor, archived.refunds[0].currency], [refund.id, "Account closed", 100, currency]);
      assert.equal((await prisma.accountAiTopUp.findUniqueOrThrow({ where: { id: topUp.id } })).userId, null);
      const subscription = await prisma.paymentPlanSubscription.findUniqueOrThrow({ where: { id: sub.id } });
      assert.deepEqual([subscription.userId, subscription.lastPeriodInvoiceId], [null, suffix]);
      await pruneFinancialArchive(new Date());
      assert.equal(await prisma.clientPayment.count({ where: { id: payment.id } }), 1);
      const afterSixYears = new Date();
      afterSixYears.setUTCFullYear(afterSixYears.getUTCFullYear() + 7);
      await pruneFinancialArchive(afterSixYears);
      const remaining = market === "PH" ? 1 : 0;
      assert.deepEqual(await Promise.all([
        prisma.clientPayment.count({ where: { id: payment.id } }), prisma.clientRefund.count({ where: { id: refund.id } }),
        prisma.accountAiTopUp.count({ where: { id: topUp.id } }), prisma.paymentPlanSubscription.count({ where: { id: sub.id } }),
      ]), Array(4).fill(remaining));
    });
  }
});

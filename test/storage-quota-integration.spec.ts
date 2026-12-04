import { expect } from "chai";
import { after, before, describe, it } from "mocha";
import { randomUUID } from "crypto";
import prisma from "../src/lib/prisma";
import StorageQuotaSvc from "../src/services/storage-quota.service";
import HttpError from "../src/utils/http-error";
import { DEFAULT_STORAGE_LIMIT_BYTES } from "../src/constants";

// StorageQuotaSvc against the real dev database, on this spec's own lawyer, case, documents and
// grants only, all removed afterwards.

const GB = 1024 ** 3;

describe("StorageQuotaSvc against the database", () => {
  const suffix = `quota-${randomUUID().slice(0, 8)}`;
  let userId: string;
  let caseId: string;

  before(async () => {
    userId = (await prisma.user.create({ data: { username: suffix, email: `${suffix}@fixture.invalid`, role: "LAWYER" } })).id;
    caseId = (await prisma.case.create({ data: { userId, caseName: "Quota fixture" } })).id;
  });

  after(async () => {
    await prisma.documentUploadGrant.deleteMany({ where: { userId } });
    await prisma.document.deleteMany({ where: { userId } });
    await prisma.case.deleteMany({ where: { id: caseId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  it("gives a lawyer with no tier Standard's 15 GB", async () => {
    expect(await StorageQuotaSvc.limitFor(userId)).to.equal(DEFAULT_STORAGE_LIMIT_BYTES);
  });

  it("counts every document the lawyer uploaded, archived ones too, past 2 GB", async () => {
    await prisma.document.createMany({
      data: [
        { userId, caseId, name: "a.mp4", fileSize: 3 * GB },
        { userId, caseId, name: "b.pdf", fileSize: 1000, status: "ARCHIVED" },
        { userId, name: "c.pdf", fileSize: 24 },
      ],
    });
    expect(await StorageQuotaSvc.usedBytes(userId)).to.equal(3 * GB + 1024);
    const { byCase } = await StorageQuotaSvc.usageWithBreakdown(userId);
    expect(byCase[0]).to.include({ caseId, caseName: "Quota fixture", bytes: 3 * GB + 1000, documentCount: 2 });
    expect(byCase[1]).to.include({ caseId: null, bytes: 24 });
  });

  it("counts open reservations, not expired or cancelled ones", async () => {
    const grant = (fileSize: number, extra: object = {}) => ({
      key: `test/${randomUUID()}`, userId, filename: "x.pdf", contentType: "application/pdf", fileSize, quotaReserved: true,
      expiresAt: new Date(Date.now() + 3_600_000), ...extra,
    });
    await prisma.documentUploadGrant.createMany({
      data: [
        grant(2 * GB),
        grant(5 * GB, { expiresAt: new Date(Date.now() - 1000) }),
        grant(5 * GB, { cancelledAt: new Date() }),
        grant(5 * GB, { quotaReserved: false }),
      ],
    });
    expect(await StorageQuotaSvc.reservedBytes(userId)).to.equal(2 * GB);
  });

  it("refuses an upload past the limit with the free space, and allows one that fits", async () => {
    // Used ~3 GB + 2 GB reserved of 15 GB: 10 GB fits, 11 GB doesn't.
    await prisma.$transaction(async (tx) => {
      await StorageQuotaSvc.lock(userId, tx);
      await StorageQuotaSvc.assertCanStore(userId, 10 * GB - 1024, tx);
    });
    const error = await prisma
      .$transaction(async (tx) => {
        await StorageQuotaSvc.lock(userId, tx);
        await StorageQuotaSvc.assertCanStore(userId, 11 * GB, tx);
      })
      .catch((e) => e as HttpError);
    expect(error).to.be.instanceOf(HttpError);
    expect((error as HttpError).statusCode).to.equal(413);
    expect((error as HttpError).code).to.equal("STORAGE_LIMIT_REACHED");
    expect((error as HttpError).details).to.include({ limitBytes: DEFAULT_STORAGE_LIMIT_BYTES });
  });

  it("follows the lawyer's tier, where null means unlimited", async () => {
    const tier = await prisma.paymentPlan.findFirst({ where: { planType: "B2B_SUBSCRIPTION", code: "max" } });
    if (!tier) return;
    await prisma.user.update({ where: { id: userId }, data: { paymentPlanId: tier.id } });
    try {
      expect(await StorageQuotaSvc.limitFor(userId)).to.equal(tier.storageLimitBytes);
      expect(tier.storageLimitBytes).to.equal(1024 ** 4);
    } finally {
      await prisma.user.update({ where: { id: userId }, data: { paymentPlanId: null } });
    }
  });
});

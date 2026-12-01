import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import prisma from "../src/lib/prisma";
import AuthRepo from "../src/repositories/auth.repository";
import UsersSvc from "../src/services/users.service";
import PlanGateSvc from "../src/services/plan-gate.service";
import LawyerAddendumSvc from "../src/services/lawyer-addendum.service";

describe("PH privacy notice review", () => {
  const originalFind = AuthRepo.findById;
  const originalUpdate = prisma.user.updateMany;
  const originalGate = PlanGateSvc.stateOf;
  const originalStatus = LawyerAddendumSvc.status;
  const envKey = "PRIVACY_NOTICE_VERSION_PH_CLIENT";
  const originalRevision = process.env[envKey];
  const account = {
    role: "USER", tenant: { code: "PH" },
    privacyNoticeVersion: null as string | null, privacyNoticeShownAt: null as Date | null,
  };
  let writes = 0;

  beforeEach(() => {
    process.env[envKey] = "ph-client-v2";
    Object.assign(account, { privacyNoticeVersion: null, privacyNoticeShownAt: null });
    writes = 0;
    AuthRepo.findById = async () => ({ ...account }) as NonNullable<Awaited<ReturnType<typeof originalFind>>>;
    PlanGateSvc.stateOf = async () => "OPEN";
    LawyerAddendumSvc.status = async () => ({ required: false, version: null, acceptedAt: null });
    Object.assign(prisma.user, { updateMany: async ({ where, data }: {
      where: typeof account & { id: string }; data: Partial<typeof account>;
    }) => {
      expect(where).to.deep.equal({ id: "fixture", tenant: { code: "PH" }, role: "USER", privacyNoticeVersion: null });
      if (account.privacyNoticeVersion !== where.privacyNoticeVersion) return { count: 0 };
      Object.assign(account, data);
      writes++;
      return { count: 1 };
    } });
  });

  afterEach(() => {
    AuthRepo.findById = originalFind;
    prisma.user.updateMany = originalUpdate;
    PlanGateSvc.stateOf = originalGate;
    LawyerAddendumSvc.status = originalStatus;
    if (originalRevision === undefined) delete process.env[envKey];
    else process.env[envKey] = originalRevision;
  });

  it("returns the published revision and preserves the first timestamp across concurrent dismissals", async () => {
    const user = await UsersSvc.getMe("fixture");
    expect(user.privacyNoticeNeedsReview).to.equal(true);
    expect(user.privacyNoticeCurrentVersion).to.equal("ph-client-v2");
    const dismiss = () => UsersSvc.dismissPrivacyNotice("fixture", user.privacyNoticeCurrentVersion);
    const [first, second] = await Promise.all([dismiss(), dismiss()]);
    expect(first.privacyNoticeShownAt).to.be.instanceOf(Date);
    expect(second).to.deep.equal(first);
    expect(await dismiss()).to.deep.equal(first);
    expect(writes).to.equal(1);
    expect((await UsersSvc.getMe("fixture")).privacyNoticeNeedsReview).to.equal(false);
  });

  it("keeps an older tab, another audience, and unversioned clients from stamping a new revision", async () => {
    const user = await UsersSvc.getMe("fixture");
    process.env[envKey] = "ph-client-v3";
    for (const version of [user.privacyNoticeCurrentVersion, "ph-lawyer-v3", undefined, null]) {
      const error = await UsersSvc.dismissPrivacyNotice("fixture", version).catch(error => error);
      expect(error).to.include({ statusCode: 409, code: "PRIVACY_NOTICE_VERSION_CHANGED" });
    }
    delete process.env[envKey];
    expect((await UsersSvc.getMe("fixture")).privacyNoticeCurrentVersion).to.equal(null);
    const unpublished = await UsersSvc.dismissPrivacyNotice("fixture", "ph-client-v3").catch(error => error);
    expect(unpublished).to.include({ statusCode: 409, code: "PRIVACY_NOTICE_VERSION_CHANGED" });
    expect(writes).to.equal(0);
    expect(account.privacyNoticeShownAt).to.equal(null);
  });
});

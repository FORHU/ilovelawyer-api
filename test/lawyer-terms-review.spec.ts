import { expect } from "chai";
import { afterEach, describe, it } from "mocha";
import AuthRepo from "../src/repositories/auth.repository";
import prisma from "../src/lib/prisma";
import UsersSvc, { lawyerTermsReview } from "../src/services/users.service";
import { termsVersionFor } from "../src/constants/auth.constants";

describe("lawyer Terms re-acceptance", () => {
  const findUser = AuthRepo.findById;
  const updateUser = prisma.user.updateMany;
  afterEach(() => {
    AuthRepo.findById = findUser;
    prisma.user.updateMany = updateUser;
  });
  for (const site of ["UK", "PH"] as const) {
    it(`stores the ${site} revision once and rejects a stale page or another site`, async () => {
      const account = { role: "LAWYER", tenant: { code: site }, trialExpiresAt: null,
        termsVersion: "old", termsAcceptedAt: new Date(0) };
      const current = termsVersionFor("LAWYER", site);
      let writes = 0;
      AuthRepo.findById = async () => account as NonNullable<Awaited<ReturnType<typeof AuthRepo.findById>>>;
      (prisma.user as any).updateMany = async ({ data }: any) => {
        writes++;
        Object.assign(account, data);
        return { count: 1 };
      };
      for (const [requestedSite, version] of [[site, "old"], [site === "UK" ? "PH" : "UK", current]]) {
        const error = await UsersSvc.acceptLawyerTerms("fixture", requestedSite, version).catch(e => e);
        expect(error.code).to.equal("TERMS_VERSION_CHANGED");
      }
      expect(writes).to.equal(0);
      expect(lawyerTermsReview(account)?.required).to.equal(true);
      await UsersSvc.acceptLawyerTerms("fixture", site, current);
      expect(lawyerTermsReview(account)?.required).to.equal(false);
      await UsersSvc.acceptLawyerTerms("fixture", site, current);
      expect(writes).to.equal(1);
      expect(account.termsAcceptedAt.getTime()).to.be.greaterThan(0);
    });
  }
  it("leaves other audiences, trial lawyers and KR unaffected", () => {
    const base = { role: "LAWYER", tenant: { code: "UK" }, termsVersion: null, termsAcceptedAt: null, trialExpiresAt: null };
    for (const user of [{ ...base, role: "USER" }, { ...base, role: "ADMIN" }, { ...base, tenant: { code: "KR" } },
      { ...base, trialExpiresAt: new Date() }]) expect(lawyerTermsReview(user)).to.equal(null);
  });
});

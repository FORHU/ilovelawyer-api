/** A lawyer's Lawyer Application (LawyerProfileSvc, /api/users/me/client-request-profile): UK and
 * PH lawyers, where verification goes after each edit, and when "accepting requests" may be on.
 * No live Postgres: the repository is monkeypatched, same idiom as test/client-case.spec.ts. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import LawyerProfileSvc, { mcleComplianceNo, missingFields, nextVerificationStatus } from "../src/services/lawyer-profile.service";
import LawyerProfileRepo from "../src/repositories/lawyer-profile.repository";
import PracticeAreaRepo from "../src/repositories/practice-area.repository";
import AuthRepo from "../src/repositories/auth.repository";
import * as mailerModule from "../src/utils/mailer";
import * as templateModule from "../src/utils/template";
import usersRoute from "../src/routes/users.route";
import { updateLawyerProfileSchema } from "../src/validation/lawyer-profile.validation";
import { listRoutes } from "./support/list-routes";

async function errorOf(promise: Promise<unknown>): Promise<{ status?: number; code?: string; missing?: unknown } | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err: any) {
    return { status: err.statusCode, code: err.code, ...(err.details?.missing ? { missing: err.details.missing } : {}) };
  }
}

/** The sites' practice areas, as PracticeAreaRepo.findByIds gives them back. */
const area = (id: string, country: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  country,
  name,
  caseArea: null,
  isActive: true,
  sortOrder: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...extra,
});
const AREAS = [
  area("uk-employment", "UK", "Employment Law", { caseArea: "EMPLOYMENT", sortOrder: 1 }),
  area("uk-family", "UK", "Family Law", { caseArea: "FAMILY", sortOrder: 0 }),
  area("uk-retired", "UK", "Retired Law", { isActive: false, sortOrder: 2 }),
  area("ph-civil", "PH", "Civil Law"),
  area("kr-civil", "KR", "민사 (Civil Law)"),
];
/** How a profile row carries an area. */
const ref = (id: string) => {
  const { id: _id, name, caseArea, isActive, sortOrder } = AREAS.find((a) => a.id === id)!;
  return { id, name, caseArea, isActive, sortOrder };
};

/** A complete UK registration, as the repository flattens it onto the row. */
const ukRegistration = { regulator: "SRA", registrationNumber: "123456", qualifiedJurisdictions: ["England and Wales"] };
const complete = { ...ukRegistration, practiceAreas: [ref("uk-employment")] };
/** The same, as a lawyer sends it. */
const completePatch = { registration: { country: "UK" as const, ...ukRegistration }, practiceAreaIds: ["uk-employment"] };

const noPh = { rollNumber: null, ibpChapter: null, ibpMembershipNumber: null, mcleNumber: null, mclePeriod: null };
const noKr = { registrationNumber: null, localBar: null, qualificationRoute: null, qualificationCohort: null, specialties: [], registeredOn: null };

function row(overrides: Record<string, unknown> = {}) {
  return {
    userId: "u1",
    country: "UK",
    regulator: null,
    registrationNumber: null,
    qualifiedJurisdictions: [],
    ph: noPh,
    kr: noKr,
    practiceAreas: [],
    bio: "",
    languages: [],
    firstConsultationFeeMinor: null,
    acceptingRequests: false,
    enabledByOrganization: true,
    pausedUntil: null,
    capacityLimit: null,
    verificationStatus: "UNSUBMITTED",
    verificationNote: null,
    verifiedAt: null,
    submittedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as any;
}

describe("Lawyer Application", () => {
  describe("missingFields / nextVerificationStatus", () => {
    it("names what an admin needs before checking the register (UK)", () => {
      expect(missingFields(row())).to.deep.equal(["regulator", "registrationNumber", "qualifiedJurisdictions", "practiceAreas"]);
      expect(missingFields(row(complete))).to.deep.equal([]);
    });

    it("needs the Roll number, IBP chapter and a practice area on PH, and nothing optional", () => {
      expect(missingFields(row({ country: "PH" }))).to.deep.equal(["rollNumber", "ibpChapter", "practiceAreas"]);
      expect(missingFields(row({ country: "PH", ph: { ...noPh, rollNumber: "12345", ibpChapter: "Manila III" }, practiceAreas: [ref("ph-civil")] }))).to.deep.equal([]);
    });

    it("needs the Korean Bar number, local bar and a practice area on KR, and nothing optional", () => {
      expect(missingFields(row({ country: "KR" }))).to.deep.equal(["registrationNumber", "localBar", "practiceAreas"]);
      expect(missingFields(row({ country: "KR", kr: { ...noKr, registrationNumber: "12345", localBar: "SEOUL" }, practiceAreas: [ref("kr-civil")] }))).to.deep.equal([]);
    });

    it("re-checks a KR profile on the registration number or local bar, not on the optional fields", () => {
      const kr = { ...noKr, registrationNumber: "12345", localBar: "SEOUL" };
      const verified = row({ country: "KR", kr, practiceAreas: [ref("kr-civil")], verificationStatus: "VERIFIED" });
      expect(nextVerificationStatus(verified, { ...verified, kr: { ...kr, specialties: ["가사"], qualificationRoute: "BAR_EXAM", qualificationCohort: 9, registeredOn: "2020-04-01" } })).to.equal("VERIFIED");
      expect(nextVerificationStatus(verified, { ...verified, kr: { ...kr, localBar: "BUSAN" } })).to.equal("PENDING");
      expect(nextVerificationStatus(verified, { ...verified, kr: { ...kr, registrationNumber: "54321" } })).to.equal("PENDING");
    });

    it("sends a newly complete profile to the admin queue", () => {
      expect(nextVerificationStatus(row(), row(complete))).to.equal("PENDING");
    });

    it("keeps a verified profile verified when only the bio or fee changes", () => {
      const verified = row({ ...complete, verificationStatus: "VERIFIED" });
      expect(nextVerificationStatus(verified, { ...verified, bio: "New bio", firstConsultationFeeMinor: 9000 })).to.equal("VERIFIED");
    });

    it("re-checks a verified or rejected UK profile when what was checked changes", () => {
      for (const status of ["VERIFIED", "REJECTED"]) {
        const before = row({ ...complete, verificationStatus: status });
        expect(nextVerificationStatus(before, { ...before, registrationNumber: "999999" }), status).to.equal("PENDING");
        expect(nextVerificationStatus(before, { ...before, qualifiedJurisdictions: ["Scotland"] }), status).to.equal("PENDING");
      }
    });

    it("re-checks a PH profile on the Roll number or IBP chapter, not on MCLE or membership", () => {
      const ph = { ...noPh, rollNumber: "12345", ibpChapter: "Manila III" };
      const before = row({ country: "PH", ph, practiceAreas: [ref("ph-civil")], verificationStatus: "VERIFIED" });
      expect(nextVerificationStatus(before, { ...before, ph: { ...ph, rollNumber: "54321" } })).to.equal("PENDING");
      expect(nextVerificationStatus(before, { ...before, ph: { ...ph, ibpChapter: "Cebu City" } })).to.equal("PENDING");
      expect(nextVerificationStatus(before, { ...before, ph: { ...ph, mcleNumber: "VII-0001", ibpMembershipNumber: "L-1" } })).to.equal("VERIFIED");
    });

    it("joins the MCLE period and number with a dash", () => {
      expect(mcleComplianceNo("VII", "0012345")).to.equal("VII-0012345");
      expect(mcleComplianceNo(null, "0012345")).to.equal("0012345");
      expect(mcleComplianceNo("VII", null)).to.equal(null);
      // Not migrated, or didn't fit: shown as stored, never prefixed twice.
      expect(mcleComplianceNo("VII", "VII-0012345")).to.equal("VII-0012345");
    });

    it("drops back to unsubmitted when a required field is cleared", () => {
      const verified = row({ ...complete, verificationStatus: "VERIFIED" });
      expect(nextVerificationStatus(verified, { ...verified, practiceAreas: [] })).to.equal("UNSUBMITTED");
    });

    it("keeps a verified profile verified when its practice areas change", () => {
      const verified = row({ ...complete, verificationStatus: "VERIFIED" });
      expect(nextVerificationStatus(verified, { ...verified, practiceAreas: [ref("uk-family")] })).to.equal("VERIFIED");
    });
  });

  describe("LawyerProfileSvc", () => {
    const original = {
      find: LawyerProfileRepo.find,
      upsert: LawyerProfileRepo.upsert,
      findLawyerTenant: LawyerProfileRepo.findLawyerTenant,
      countOpenForLawyers: LawyerProfileRepo.countOpenForLawyers,
    };
    const originalFindByIds = PracticeAreaRepo.findByIds;
    const originalMail = { findById: AuthRepo.findById, sendEmail: mailerModule.sendEmail, renderTemplate: templateModule.renderTemplate };
    let stored: any;
    let who: { role: string; tenantCode: string | null } | null;
    let sent: { template: string; to: string }[];
    let mailFails: boolean;

    beforeEach(() => {
      stored = null;
      who = { role: "LAWYER", tenantCode: "UK" };
      (LawyerProfileRepo as any).find = async () => stored;
      (LawyerProfileRepo as any).upsert = async (_userId: string, data: any) => (stored = { userId: "u1", ...data });
      (LawyerProfileRepo as any).findLawyerTenant = async () => who;
      (LawyerProfileRepo as any).countOpenForLawyers = async () => new Map();
      (PracticeAreaRepo as any).findByIds = async (ids: string[]) => AREAS.filter((a) => ids.includes(a.id));
      sent = [];
      mailFails = false;
      let template = "";
      (AuthRepo as any).findById = async (id: string) => ({ id, email: "jane@firm.co.uk", name: "Jane" });
      (templateModule as any).renderTemplate = async (name: string) => ((template = name), "<html/>");
      (mailerModule as any).sendEmail = async ({ to }: { to: string }) => {
        if (mailFails) throw new Error("SES down");
        sent.push({ template, to });
      };
    });
    afterEach(() => {
      Object.assign(LawyerProfileRepo, original);
      (PracticeAreaRepo as any).findByIds = originalFindByIds;
      (AuthRepo as any).findById = originalMail.findById;
      (mailerModule as any).sendEmail = originalMail.sendEmail;
      (templateModule as any).renderTemplate = originalMail.renderTemplate;
    });

    describe("the 'thanks for signing up' email (#1083)", () => {
      it("is sent once, when the application is first submitted", async () => {
        await LawyerProfileSvc.update("u1", completePatch);
        expect(stored.verificationStatus).to.equal("PENDING");
        expect(sent).to.deep.equal([{ template: "signup-pending", to: "jane@firm.co.uk" }]);

        await LawyerProfileSvc.update("u1", { bio: "Employment specialist" });
        expect(sent).to.have.length(1);
      });

      it("isn't sent for an application that's still incomplete", async () => {
        await LawyerProfileSvc.update("u1", { registration: { country: "UK", regulator: "SRA" } });
        expect(stored.verificationStatus).to.equal("UNSUBMITTED");
        expect(sent).to.deep.equal([]);
      });

      it("isn't sent again when a rejected application is resubmitted", async () => {
        stored = row({ ...complete, verificationStatus: "REJECTED", submittedAt: new Date("2026-11-01") });
        await LawyerProfileSvc.update("u1", { registration: { country: "UK", registrationNumber: "654321" } });
        expect(stored.verificationStatus).to.equal("PENDING");
        expect(sent).to.deep.equal([]);
      });

      it("doesn't fail the save when the email can't be sent", async () => {
        mailFails = true;
        const dto = await LawyerProfileSvc.update("u1", completePatch);
        expect(dto.verification.status).to.equal("PENDING");
      });
    });

    it("shows an empty, unsubmitted UK application to a UK lawyer who hasn't filled it in", async () => {
      const dto = await LawyerProfileSvc.get("u1");
      expect(dto.country).to.equal("UK");
      expect(dto.registration).to.deep.equal({ country: "UK", regulator: null, registrationNumber: null, qualifiedJurisdictions: [] });
      expect(dto.verification.status).to.equal("UNSUBMITTED");
      expect(dto.missing).to.have.length(4);
      expect(dto.acceptingRequests).to.equal(false);
    });

    it("gives a PH lawyer a PH application, in pesos", async () => {
      who = { role: "LAWYER", tenantCode: "PH" };
      expect((await LawyerProfileSvc.get("u1")).registration).to.deep.equal({ country: "PH", ...noPh, mcleComplianceNo: null });

      const dto = await LawyerProfileSvc.update("u1", {
        registration: { country: "PH", rollNumber: "12345", ibpChapter: "Manila III" },
        practiceAreaIds: ["ph-civil"],
        firstConsultationFee: { amountMinor: 150000, currency: "PHP" },
      });
      expect(stored.country).to.equal("PH");
      expect(stored.ph).to.include({ rollNumber: "12345", ibpChapter: "Manila III" });
      expect(dto.verification.status).to.equal("PENDING");
      expect(dto.firstConsultationFee).to.deep.equal({ amountMinor: 150000, currency: "PHP" });
      expect(dto.practiceAreas).to.deep.equal([{ id: "ph-civil", name: "Civil Law", isActive: true }]);
    });

    it("gives a KR lawyer a KR application, in won", async () => {
      who = { role: "LAWYER", tenantCode: "KR" };
      expect((await LawyerProfileSvc.get("u1")).registration).to.deep.equal({ country: "KR", ...noKr });

      const dto = await LawyerProfileSvc.update("u1", {
        registration: { country: "KR", registrationNumber: "12345", localBar: "SEOUL", qualificationRoute: "BAR_EXAM", qualificationCohort: 9, specialties: ["가사", "이혼"], registeredOn: "2020-04-01" },
        practiceAreaIds: ["kr-civil"],
        firstConsultationFee: { amountMinor: 100000, currency: "KRW" },
      });
      expect(stored.country).to.equal("KR");
      expect(stored.kr).to.deep.include({ registrationNumber: "12345", localBar: "SEOUL", qualificationCohort: 9, registeredOn: "2020-04-01" });
      expect(dto.registration).to.deep.include({ country: "KR", specialties: ["가사", "이혼"] });
      expect(dto.verification.status).to.equal("PENDING");
      expect(dto.firstConsultationFee).to.deep.equal({ amountMinor: 100000, currency: "KRW" });
    });

    it("lets a verified KR lawyer accept client requests: KR clients have them", async () => {
      who = { role: "LAWYER", tenantCode: "KR" };
      stored = row({ country: "KR", kr: { ...noKr, registrationNumber: "12345", localBar: "SEOUL" }, practiceAreas: [ref("kr-civil")], verificationStatus: "VERIFIED" });
      expect(await errorOf(LawyerProfileSvc.update("u1", { acceptingRequests: true }))).to.not.deep.equal({ status: 403, code: "NOT_UK_TENANT" });
    });

    it("never lets a PH lawyer accept client requests: PH clients don't have them yet", async () => {
      who = { role: "LAWYER", tenantCode: "PH" };
      stored = row({ country: "PH", practiceAreas: [ref("ph-civil")], verificationStatus: "VERIFIED" });
      expect(await errorOf(LawyerProfileSvc.update("u1", { acceptingRequests: true }))).to.deep.equal({ status: 403, code: "NOT_UK_TENANT" });
    });

    it("saves practice areas in the site's order and gives them back by name", async () => {
      const dto = await LawyerProfileSvc.update("u1", { practiceAreaIds: ["uk-employment", "uk-family"] });
      expect(stored.practiceAreas.map((a: any) => a.id)).to.deep.equal(["uk-family", "uk-employment"]);
      expect(dto.practiceAreas).to.deep.equal([
        { id: "uk-family", name: "Family Law", isActive: true },
        { id: "uk-employment", name: "Employment Law", isActive: true },
      ]);
    });

    it("refuses another site's practice area, or one that doesn't exist", async () => {
      expect(await errorOf(LawyerProfileSvc.update("u1", { practiceAreaIds: ["ph-civil"] }))).to.deep.equal({ status: 400, code: "UNKNOWN_PRACTICE_AREA" });
      expect(await errorOf(LawyerProfileSvc.update("u1", { practiceAreaIds: ["nope"] }))).to.deep.equal({ status: 400, code: "UNKNOWN_PRACTICE_AREA" });
    });

    it("won't add a switched-off practice area, but keeps one the lawyer already holds", async () => {
      expect(await errorOf(LawyerProfileSvc.update("u1", { practiceAreaIds: ["uk-retired"] }))).to.deep.equal({ status: 400, code: "PRACTICE_AREA_INACTIVE" });

      stored = row({ ...complete, practiceAreas: [ref("uk-employment"), ref("uk-retired")] });
      const dto = await LawyerProfileSvc.update("u1", { practiceAreaIds: ["uk-employment", "uk-retired"], bio: "Still here" });
      expect(dto.practiceAreas).to.deep.include({ id: "uk-retired", name: "Retired Law", isActive: false });
    });

    it("refuses registration details for the other country", async () => {
      who = { role: "LAWYER", tenantCode: "PH" };
      expect(await errorOf(LawyerProfileSvc.update("u1", completePatch))).to.deep.equal({ status: 400, code: "WRONG_COUNTRY" });
    });

    it("refuses a lawyer on a site without applications, and a client account", async () => {
      who = { role: "LAWYER", tenantCode: null };
      expect(await errorOf(LawyerProfileSvc.get("u1"))).to.deep.equal({ status: 403, code: "NOT_SUPPORTED_TENANT" });
      who = { role: "USER", tenantCode: "UK" };
      expect(await errorOf(LawyerProfileSvc.update("u1", { bio: "x" }))).to.deep.equal({ status: 403, code: "NOT_A_LAWYER" });
    });

    it("saves the fee in pence and gives it back as GBP", async () => {
      const dto = await LawyerProfileSvc.update("u1", { ...completePatch, firstConsultationFee: { amountMinor: 15000, currency: "GBP" } });
      expect(stored.firstConsultationFeeMinor).to.equal(15000);
      expect(dto.firstConsultationFee).to.deep.equal({ amountMinor: 15000, currency: "GBP" });
      expect(dto.verification.status).to.equal("PENDING");
    });

    it("won't switch on accepting requests until the profile is complete, then verified", async () => {
      expect(await errorOf(LawyerProfileSvc.update("u1", { acceptingRequests: true }))).to.deep.equal({
        status: 422,
        code: "PROFILE_INCOMPLETE",
        missing: ["regulator", "registrationNumber", "qualifiedJurisdictions", "practiceAreas"],
      });
      stored = row({ ...complete, verificationStatus: "PENDING" });
      expect(await errorOf(LawyerProfileSvc.update("u1", { acceptingRequests: true }))).to.deep.equal({ status: 403, code: "LAWYER_NOT_VERIFIED" });
      stored = row({ ...complete, verificationStatus: "VERIFIED", verifiedAt: new Date() });
      expect((await LawyerProfileSvc.update("u1", { acceptingRequests: true })).acceptingRequests).to.equal(true);
    });

    it("never lets a PH lawyer accept client requests (UK only)", async () => {
      who = { role: "LAWYER", tenantCode: "PH" };
      stored = row({ country: "PH", ph: { ...noPh, rollNumber: "1", ibpChapter: "Manila III" }, practiceAreas: [ref("ph-civil")], verificationStatus: "VERIFIED" });
      expect(await errorOf(LawyerProfileSvc.update("u1", { acceptingRequests: true }))).to.deep.equal({ status: 403, code: "NOT_UK_TENANT" });
    });

    it("switches accepting off, rather than refusing the save, when a verified lawyer changes their number", async () => {
      stored = row({ ...complete, verificationStatus: "VERIFIED", verifiedAt: new Date(), acceptingRequests: true });
      const dto = await LawyerProfileSvc.update("u1", { registration: { country: "UK", registrationNumber: "654321" } });
      expect(dto).to.include({ acceptingRequests: false });
      expect(dto.verification).to.deep.equal({ status: "PENDING", note: null, verifiedAt: null });
    });

    it("dates the submission when the profile joins the admin queue, and again on a resubmission", async () => {
      await LawyerProfileSvc.update("u1", { bio: "Draft" });
      expect(stored.submittedAt).to.equal(null);

      await LawyerProfileSvc.update("u1", completePatch);
      expect(stored.verificationStatus).to.equal("PENDING");
      expect(stored.submittedAt).to.be.instanceOf(Date);

      const first = new Date("2026-10-01T00:00:00Z");
      stored = row({ ...complete, verificationStatus: "REJECTED", verificationNote: "Wrong number", submittedAt: first });
      await LawyerProfileSvc.update("u1", { registration: { country: "UK", registrationNumber: "654321" } });
      expect(stored.verificationStatus).to.equal("PENDING");
      expect(stored.submittedAt.getTime()).to.be.greaterThan(first.getTime());
    });

    it("keeps the submission date when an edit doesn't change the status", async () => {
      const first = new Date("2026-10-01T00:00:00Z");
      for (const status of ["PENDING", "VERIFIED"]) {
        stored = row({ ...complete, verificationStatus: status, verifiedAt: status === "VERIFIED" ? new Date() : null, submittedAt: first });
        await LawyerProfileSvc.update("u1", { bio: "New bio" });
        expect(stored.verificationStatus, status).to.equal(status);
        expect(stored.submittedAt, status).to.equal(first);
      }
    });

    it("keeps the country a lawyer applied in, even if their site later changes", async () => {
      stored = row({ ...complete, country: "UK" });
      who = { role: "LAWYER", tenantCode: "PH" };
      expect((await LawyerProfileSvc.get("u1")).country).to.equal("UK");
    });

    it("keeps pause and capacity", async () => {
      const until = new Date("2026-11-01T00:00:00Z");
      const dto = await LawyerProfileSvc.update("u1", { pausedUntil: until, capacityLimit: 3 });
      expect(dto).to.include({ pausedUntil: until, capacityLimit: 3 });
    });
  });

  describe("validation", () => {
    it("UK: takes only UK jurisdictions, practice area ids (each once) and GBP", () => {
      const uk = updateLawyerProfileSchema("UK");
      expect(uk.validate(completePatch).error).to.equal(undefined);
      expect(uk.validate({ registration: { country: "UK", qualifiedJurisdictions: ["Wales"] } }).error).to.not.equal(undefined);
      expect(uk.validate({ practiceAreaIds: ["a", "a"] }).error).to.not.equal(undefined);
      expect(uk.validate({ firstConsultationFee: { amountMinor: 100, currency: "PHP" } }).error).to.not.equal(undefined);
      expect(uk.validate({ capacityLimit: 0 }).error).to.not.equal(undefined);
      expect(uk.validate({ registration: { country: "PH", rollNumber: "1" } }).error).to.not.equal(undefined);
    });

    it("PH: takes the PH registration, practice area ids and pesos", () => {
      const ph = updateLawyerProfileSchema("PH");
      expect(ph.validate({ registration: { country: "PH", rollNumber: "12345", ibpChapter: "Manila III", mclePeriod: "VII" }, practiceAreaIds: ["ph-civil"] }).error).to.equal(undefined);
      expect(ph.validate({ firstConsultationFee: { amountMinor: 100, currency: "GBP" } }).error).to.not.equal(undefined);
      expect(ph.validate({ registration: { country: "UK", regulator: "SRA" } }).error).to.not.equal(undefined);
    });
  });

  describe("validation (KR)", () => {
    const kr = updateLawyerProfileSchema("KR");
    it("takes the KR registration: digits, a known local bar and route, a cohort, specialties and a past date", () => {
      const ok = { country: "KR", registrationNumber: "12345", localBar: "SEOUL", qualificationRoute: "JRTI", qualificationCohort: 41, specialties: ["가사법"], registeredOn: "2012-02-01" };
      expect(kr.validate({ registration: ok, practiceAreaIds: ["kr-civil"], firstConsultationFee: { amountMinor: 100000, currency: "KRW" } }).error).to.equal(undefined);
      expect(kr.validate({ registration: { ...ok, registrationNumber: "KBA-12345" } }).error).to.not.equal(undefined);
      expect(kr.validate({ registration: { ...ok, localBar: "TOKYO" } }).error).to.not.equal(undefined);
      expect(kr.validate({ registration: { ...ok, qualificationRoute: "LAW_SCHOOL" } }).error).to.not.equal(undefined);
      expect(kr.validate({ registration: { ...ok, qualificationCohort: 0 } }).error).to.not.equal(undefined);
      expect(kr.validate({ registration: { ...ok, specialties: ["Family 1"] } }).error).to.not.equal(undefined);
      expect(kr.validate({ registration: { ...ok, registeredOn: "2012-02-30" } }).error).to.not.equal(undefined);
      expect(kr.validate({ registration: { ...ok, registeredOn: "2999-01-01" } }).error).to.not.equal(undefined);
    });

    it("takes fees in won only, up to ₩10,000,000, and never another country's registration", () => {
      expect(kr.validate({ firstConsultationFee: { amountMinor: 10_000_000, currency: "KRW" } }).error).to.equal(undefined);
      expect(kr.validate({ firstConsultationFee: { amountMinor: 10_000_001, currency: "KRW" } }).error).to.not.equal(undefined);
      expect(kr.validate({ firstConsultationFee: { amountMinor: 100, currency: "GBP" } }).error).to.not.equal(undefined);
      expect(kr.validate({ registration: { country: "PH", rollNumber: "1" } }).error).to.not.equal(undefined);
    });
  });

  it("is served at /users/me/client-request-profile", () => {
    const routes = listRoutes(usersRoute).map((r) => `${r.method} ${r.path}`);
    expect(routes).to.include.members(["GET /me/client-request-profile", "PATCH /me/client-request-profile", "POST /me/setup/complete"]);
  });
});

import type { LawyerVerificationStatus } from "@prisma/client";
import { CLIENT_REQUESTS_OPEN_TENANTS } from "../constants/client-sites.constants";
import type { TenantCode } from "../types/tenant-code";
import LawyerProfileRepo, {
  type KrRegistrationFields,
  type LawyerProfileRow,
  type PhRegistrationFields,
  type UkRegistrationFields,
} from "../repositories/lawyer-profile.repository";
import PracticeAreaSvc from "./practice-area.service";
import LawyerInviteSvc from "./lawyer-invite.service";
import AuthRepo from "../repositories/auth.repository";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";
import { sendEmail } from "../utils/mailer";
import { renderTemplate } from "../utils/template";
import { FEE_CURRENCY_BY_COUNTRY, isLawyerCountry, type LawyerCountry } from "../constants/lawyer-application.constants";
import { DIGITS_PATTERN } from "../constants/field-rules";

/** The registration part of a save, tagged with the country it's for. */
export type RegistrationPatch =
  | ({ country: "UK" } & Partial<UkRegistrationFields>)
  | ({ country: "PH" } & Partial<PhRegistrationFields>)
  | ({ country: "KR" } & Partial<KrRegistrationFields>);

/** What a lawyer can change. Verification and the organization's switch are set elsewhere. */
export interface LawyerProfilePatch {
  registration?: RegistrationPatch;
  /** PracticeArea ids from the site's list; replaces the areas held. */
  practiceAreaIds?: string[];
  bio?: string;
  languages?: string[];
  firstConsultationFee?: { amountMinor: number; currency: string } | null;
  acceptingRequests?: boolean;
  pausedUntil?: Date | null;
  capacityLimit?: number | null;
}

type ProfileFields = Omit<LawyerProfileRow, "userId" | "createdAt" | "updatedAt">;

function empty(country: LawyerCountry): ProfileFields {
  return {
    country,
    regulator: null,
    registrationNumber: null,
    qualifiedJurisdictions: [],
    ph: { rollNumber: null, ibpChapter: null, ibpMembershipNumber: null, mcleNumber: null, mclePeriod: null },
    kr: { registrationNumber: null, localBar: null, qualificationRoute: null, qualificationCohort: null, specialties: [], registeredOn: null },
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
    firstVerifiedAt: null,
    submittedAt: null,
  };
}

const blank = (v: string | null) => !v?.trim();

/** What an admin needs before they can check the application. UK: what the regulator's register
 * is searched by. PH: the Roll of Attorneys number and IBP chapter (the rest is optional until the
 * PH rules are final). KR: the Korean Bar Association number and local bar (the qualification route,
 * specialties and registration date are optional). All: at least one practice area. */
export function missingFields(
  p: Pick<ProfileFields, "country" | "regulator" | "registrationNumber" | "qualifiedJurisdictions" | "practiceAreas" | "ph" | "kr">,
): string[] {
  const missing: string[] = [];
  if (p.country === "PH") {
    if (blank(p.ph.rollNumber)) missing.push("rollNumber");
    if (blank(p.ph.ibpChapter)) missing.push("ibpChapter");
  } else if (p.country === "KR") {
    if (blank(p.kr.registrationNumber)) missing.push("registrationNumber");
    if (!p.kr.localBar) missing.push("localBar");
  } else {
    if (!p.regulator) missing.push("regulator");
    if (blank(p.registrationNumber)) missing.push("registrationNumber");
    if (p.qualifiedJurisdictions.length === 0) missing.push("qualifiedJurisdictions");
  }
  if (p.practiceAreas.length === 0) missing.push("practiceAreas");
  return missing;
}

function sameSet(a: string[], b: string[]) {
  return a.length === b.length && a.every((x) => b.includes(x));
}

const same = (a: string | null, b: string | null) => (a ?? "").trim() === (b ?? "").trim();

/** Whether an edit changed what the admin checked. UK: regulator, number or jurisdictions. PH: the
 * Roll number or IBP chapter (membership and MCLE details are optional and don't count). KR: the
 * registration number or local bar (the optional fields don't count). */
function checkedFieldsChanged(before: ProfileFields, after: ProfileFields): boolean {
  if (after.country === "PH") return !same(before.ph.rollNumber, after.ph.rollNumber) || !same(before.ph.ibpChapter, after.ph.ibpChapter);
  if (after.country === "KR") return !same(before.kr.registrationNumber, after.kr.registrationNumber) || before.kr.localBar !== after.kr.localBar;
  return before.regulator !== after.regulator || !same(before.registrationNumber, after.registrationNumber) || !sameSet(before.qualifiedJurisdictions, after.qualifiedJurisdictions);
}

/**
 * Where verification goes after an edit. A complete application waits for an admin (PENDING).
 * Changing what the admin checked sends a VERIFIED or REJECTED one back to PENDING, since the check
 * no longer covers it. Other edits leave the status alone.
 */
export function nextVerificationStatus(before: ProfileFields, after: ProfileFields): LawyerVerificationStatus {
  if (missingFields(after).length > 0) return "UNSUBMITTED";
  if (before.verificationStatus === "UNSUBMITTED" || checkedFieldsChanged(before, after)) return "PENDING";
  return before.verificationStatus;
}

/** The PH lawyer's "MCLE Compliance No.": the period, a dash and the number (VII-0012345). A number
 * with no period, or one stored before the two were split, is shown as it is. */
export function mcleComplianceNo(period: string | null, number: string | null): string | null {
  if (!number) return null;
  return period && DIGITS_PATTERN.test(number) ? `${period}-${number}` : number;
}

function registrationDto(p: ProfileFields) {
  // Added here, not on `p.ph`: the repository writes that object straight back to the database.
  if (p.country === "PH") return { country: "PH" as const, ...p.ph, mcleComplianceNo: mcleComplianceNo(p.ph.mclePeriod, p.ph.mcleNumber) };
  if (p.country === "KR") return { country: "KR" as const, ...p.kr };
  return { country: "UK" as const, regulator: p.regulator, registrationNumber: p.registrationNumber, qualifiedJurisdictions: p.qualifiedJurisdictions };
}

/** `openEngagements` defaults to 0 for callers that don't have it to hand (the admin verification
 * queue, where it isn't meaningful yet) — pass LawyerProfileRepo.countOpenForLawyers's count for a
 * lawyer looking at their own profile. */
export function toDto(p: ProfileFields, openEngagements = 0) {
  const country = p.country as LawyerCountry;
  return {
    country,
    registration: registrationDto(p),
    // isActive false: an admin has since switched the area off. The lawyer keeps it until they drop it.
    practiceAreas: p.practiceAreas.map(({ id, name, isActive }) => ({ id, name, isActive })),
    bio: p.bio,
    languages: p.languages,
    firstConsultationFee: p.firstConsultationFeeMinor === null ? null : { amountMinor: p.firstConsultationFeeMinor, currency: FEE_CURRENCY_BY_COUNTRY[country] },
    acceptingRequests: p.acceptingRequests,
    enabledByOrganization: p.enabledByOrganization,
    pausedUntil: p.pausedUntil,
    capacityLimit: p.capacityLimit,
    openEngagements,
    verification: { status: p.verificationStatus, note: p.verificationNote, verifiedAt: p.verifiedAt },
    missing: missingFields(p),
  };
}

/** Folds a registration patch into the profile. A patch for the other country is refused: the
 * application's country is the lawyer's site, not something they choose. */
function applyRegistration(p: ProfileFields, patch: RegistrationPatch | undefined): ProfileFields {
  if (!patch) return p;
  if (patch.country !== p.country) {
    throw new HttpError(`This is a ${p.country} application; send ${p.country} registration details.`, 400, "WRONG_COUNTRY");
  }
  switch (patch.country) {
    case "PH": {
      const { country: _country, ...fields } = patch;
      return { ...p, ph: { ...p.ph, ...fields } };
    }
    case "KR": {
      const { country: _country, ...fields } = patch;
      return { ...p, kr: { ...p.kr, ...fields } };
    }
    default: {
      const { country: _country, ...fields } = patch;
      return { ...p, ...fields };
    }
  }
}

/**
 * A lawyer's Lawyer Application: their registration (per country), what they take on and what
 * clients see, and on the UK site whether they're accepting client requests now. An admin verifies
 * it (#506). UK matching (#509) uses it; on the PH site approval only shows a badge for now. On the
 * KR site approval lets the lawyer in (verify before plan, like UK); client requests stay UK only.
 */
export default class LawyerProfileSvc {
  static async get(userId: string) {
    const country = await LawyerProfileSvc.countryOf(userId);
    const row = await LawyerProfileRepo.find(userId);
    const openEngagements = (await LawyerProfileRepo.countOpenForLawyers([userId])).get(userId) ?? 0;
    return toDto(row ?? empty(country), openEngagements);
  }

  static async update(userId: string, patch: LawyerProfilePatch) {
    const country = await LawyerProfileSvc.countryOf(userId);
    const before: ProfileFields = (await LawyerProfileRepo.find(userId)) ?? empty(country);
    const { registration, firstConsultationFee, practiceAreaIds, ...rest } = patch;
    const after: ProfileFields = {
      ...applyRegistration(before, registration),
      ...rest,
      ...(practiceAreaIds !== undefined ? { practiceAreas: await PracticeAreaSvc.forLawyer(country, practiceAreaIds, before.practiceAreas) } : {}),
      ...(firstConsultationFee !== undefined ? { firstConsultationFeeMinor: firstConsultationFee?.amountMinor ?? null } : {}),
    };
    after.verificationStatus = nextVerificationStatus(before, after);
    // A lawyer a platform admin invited (LawyerInviteSvc) skips the admin queue the first time: the
    // invite is the admin's say-so. Only the first: a later change to what was checked goes to an
    // admin like anyone's.
    const invite = after.verificationStatus === "PENDING" && !before.firstVerifiedAt ? await LawyerInviteSvc.acceptedBy(userId) : null;
    const now = new Date();
    if (invite) {
      after.verificationStatus = "VERIFIED";
      after.verificationNote = null;
      after.verifiedAt = now;
      after.submittedAt = now;
    } else if (after.verificationStatus !== before.verificationStatus) {
      after.verifiedAt = after.verificationStatus === "VERIFIED" ? before.verifiedAt : null;
      // Joining (or rejoining) the admin queue: a fresh date, so a resubmission isn't ranked by
      // the first attempt.
      if (after.verificationStatus === "PENDING") {
        after.verificationNote = null;
        after.submittedAt = now;
      }
    }

    // Only an explicit switch-on is refused. A lawyer who was already accepting and then clears a
    // required field, or changes what was verified, is switched off instead, so the edit still saves.
    if (after.acceptingRequests) {
      const missing = missingFields(after);
      if (patch.acceptingRequests && !CLIENT_REQUESTS_OPEN_TENANTS.has(after.country as TenantCode)) {
        throw new HttpError("Client requests aren't available on this site yet", 403, "NOT_UK_TENANT");
      }
      if (patch.acceptingRequests && missing.length) {
        throw new HttpError("Finish your profile before accepting client requests.", 422, "PROFILE_INCOMPLETE", { missing });
      }
      if (patch.acceptingRequests && after.verificationStatus !== "VERIFIED") {
        throw new HttpError("You can accept client requests once we've verified your registration.", 403, "LAWYER_NOT_VERIFIED");
      }
      if (missing.length || after.verificationStatus !== "VERIFIED") after.acceptingRequests = false;
    }

    const saved = await LawyerProfileRepo.upsert(userId, after);
    // An invited lawyer's free trial starts now, and they're told that instead of "we've received
    // your application".
    if (invite) await LawyerInviteSvc.completeApplication(userId, invite, now);
    // #1083: the "thanks for signing up" email goes out when the application is first submitted.
    // submittedAt is never cleared, so a resubmission (after a rejection, or an edit to checked
    // fields) doesn't send it again.
    else if (!before.submittedAt && saved.verificationStatus === "PENDING") await LawyerProfileSvc.sendApplicationReceived(userId);
    const openEngagements = (await LawyerProfileRepo.countOpenForLawyers([userId])).get(userId) ?? 0;
    return toDto(saved, openEngagements);
  }

  /** Non-fatal by design: the application is saved by then, and a mail failure must not turn the
   * save into an error the lawyer would retry. */
  private static async sendApplicationReceived(userId: string) {
    try {
      const user = await AuthRepo.findById(userId);
      if (!user) return;
      const html = await renderTemplate("signup-pending", { name: user.name || "there" });
      await sendEmail({ to: user.email, subject: "We've received your ilovelawyer application", html });
    } catch (err) {
      logger.error("Failed to send signup-pending email", { err, userId });
    }
  }

  /** The country a lawyer applies in: their site. Only lawyers on a site with a Lawyer Application
   * (UK, PH, KR) have one. A lawyer who already applied keeps the country they applied in. */
  static async countryOf(userId: string): Promise<LawyerCountry> {
    const who = await LawyerProfileRepo.findLawyerTenant(userId);
    if (!who || who.role !== "LAWYER") throw new HttpError("Lawyer applications are for lawyer accounts", 403, "NOT_A_LAWYER");
    const existing = await LawyerProfileRepo.find(userId);
    if (existing && isLawyerCountry(existing.country)) return existing.country;
    if (!isLawyerCountry(who.tenantCode)) throw new HttpError("Lawyer applications aren't available on this site", 403, "NOT_SUPPORTED_TENANT");
    return who.tenantCode;
  }
}

import { LawyerClientProfile, LawyerKrRegistration, LawyerPhRegistration, LawyerUkRegistration, LawyerVerificationStatus, PracticeArea, Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import type { LawyerCountry } from "../constants/lawyer-application.constants";
import { PRACTICE_AREAS_INCLUDE, toPracticeAreaRefs, type PracticeAreaRef } from "./practice-area.repository";

/** The PH registration fields, all null until the lawyer fills them in. */
export interface PhRegistrationFields {
  rollNumber: string | null;
  ibpChapter: string | null;
  ibpMembershipNumber: string | null;
  mcleNumber: string | null;
  mclePeriod: string | null;
}

/** The UK registration fields, flat on the profile as the client hand-off code reads them. */
export interface UkRegistrationFields {
  regulator: string | null;
  registrationNumber: string | null;
  qualifiedJurisdictions: string[];
}

/** The KR registration fields (Korean Bar Association), null or empty until the lawyer fills them in.
 * `registeredOn` is a calendar date, "YYYY-MM-DD". */
export interface KrRegistrationFields {
  registrationNumber: string | null;
  localBar: string | null;
  qualificationRoute: string | null;
  qualificationCohort: number | null;
  specialties: string[];
  registeredOn: string | null;
}

const REGISTRATIONS = { ukRegistration: true, phRegistration: true, krRegistration: true, ...PRACTICE_AREAS_INCLUDE } satisfies Prisma.LawyerClientProfileInclude;

/** A DB date column (midnight UTC) as "YYYY-MM-DD", and back. */
const toYmd = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
const fromYmd = (s: string | null) => (s ? new Date(`${s}T00:00:00.000Z`) : null);

function krFields(kr: LawyerKrRegistration | null): KrRegistrationFields {
  return {
    registrationNumber: kr?.registrationNumber ?? null,
    localBar: kr?.localBar ?? null,
    qualificationRoute: kr?.qualificationRoute ?? null,
    qualificationCohort: kr?.qualificationCohort ?? null,
    specialties: kr?.specialties ?? [],
    registeredOn: toYmd(kr?.registeredOn),
  };
}

/** What the admin queue shows beside the application: who the lawyer is and their firm, details
 * included (a user is in at most one organization). */
const ADMIN_ROW_INCLUDE = {
  ...REGISTRATIONS,
  user: {
    select: {
      name: true,
      email: true,
      organizationMemberships: {
        select: {
          organization: {
            select: {
              name: true,
              isPersonal: true,
              phone: true,
              addressLine1: true,
              addressLine2: true,
              city: true,
              postcode: true,
              firmRegulator: true,
              firmRegistrationNumber: true,
              firmType: true,
              businessRegistrationNumber: true,
            },
          },
        },
      },
      // The admin's invite, when there was one: it verified the first application (LawyerInviteSvc).
      lawyerInvite: { select: { createdAt: true, invitedBy: { select: { name: true, email: true } } } },
    },
  },
} satisfies Prisma.LawyerClientProfileInclude;

/** A profile row with its country's registration folded in: the UK fields flat (the client hand-off
 * code reads them that way), the PH ones under `ph` and the KR ones under `kr`, and its practice
 * areas in picker order. Storage keeps one table per country; this is the shape every caller works
 * with. */
function flatten<
  T extends {
    ukRegistration: LawyerUkRegistration | null;
    phRegistration: LawyerPhRegistration | null;
    krRegistration: LawyerKrRegistration | null;
    practiceAreas: { practiceArea: PracticeArea }[];
  },
>(row: T) {
  const { ukRegistration: uk, phRegistration: ph, krRegistration: kr, practiceAreas, ...rest } = row;
  return {
    ...rest,
    practiceAreas: toPracticeAreaRefs(practiceAreas),
    regulator: uk?.regulator ?? null,
    registrationNumber: uk?.registrationNumber ?? null,
    qualifiedJurisdictions: uk?.qualifiedJurisdictions ?? [],
    ph: {
      rollNumber: ph?.rollNumber ?? null,
      ibpChapter: ph?.ibpChapter ?? null,
      ibpMembershipNumber: ph?.ibpMembershipNumber ?? null,
      mcleNumber: ph?.mcleNumber ?? null,
      mclePeriod: ph?.mclePeriod ?? null,
    } satisfies PhRegistrationFields,
    kr: krFields(kr),
  };
}

export type LawyerProfileRow = LawyerClientProfile &
  UkRegistrationFields & { ph: PhRegistrationFields; kr: KrRegistrationFields; practiceAreas: PracticeAreaRef[] };
export type AdminLawyerProfileRow = ReturnType<typeof flatten<Prisma.LawyerClientProfileGetPayload<{ include: typeof ADMIN_ROW_INCLUDE }>>>;

/** Everything a lawyer's save writes: the shared profile fields and their country's registration. */
export type LawyerProfileData = Omit<LawyerProfileRow, "userId" | "createdAt" | "updatedAt">;

function registrationWrites(country: LawyerCountry, data: UkRegistrationFields & { ph: PhRegistrationFields; kr: KrRegistrationFields }) {
  switch (country) {
    case "PH":
      return { phRegistration: { upsert: { create: { ...data.ph }, update: { ...data.ph } } } };
    case "KR": {
      const kr = { ...data.kr, registeredOn: fromYmd(data.kr.registeredOn) };
      return { krRegistration: { upsert: { create: kr, update: kr } } };
    }
    case "UK": {
      const uk = { regulator: data.regulator, registrationNumber: data.registrationNumber, qualifiedJurisdictions: data.qualifiedJurisdictions };
      return { ukRegistration: { upsert: { create: uk, update: uk } } };
    }
    default: {
      const unhandled: never = country;
      throw new Error(`No registration table for ${unhandled}`);
    }
  }
}

export default class LawyerProfileRepo {
  static async find(userId: string): Promise<LawyerProfileRow | null> {
    const row = await prisma.lawyerClientProfile.findUnique({ where: { userId }, include: REGISTRATIONS });
    return row && flatten(row);
  }

  /** Saves the shared fields, the registration of the profile's own country, and the practice areas
   * (replacing the ones it had). */
  static async upsert(userId: string, data: LawyerProfileData): Promise<LawyerProfileRow> {
    // firstVerifiedAt is markFirstVerified's alone: a save that read the profile before an admin
    // verified it mustn't write it back empty.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { regulator, registrationNumber, qualifiedJurisdictions, ph, kr, practiceAreas, firstVerifiedAt, ...base } = data;
    const country = base.country as LawyerCountry;
    const registration = { regulator, registrationNumber, qualifiedJurisdictions, ph, kr };
    // Created bare, then the registration and areas written in the same transaction: a nested write
    // needs the parent row to exist, and an update-path write covers both a new and an existing profile.
    const row = await prisma.$transaction(async (tx) => {
      await tx.lawyerClientProfile.upsert({ where: { userId }, create: { userId, ...base }, update: base });
      return tx.lawyerClientProfile.update({
        where: { userId },
        data: {
          ...registrationWrites(country, registration),
          practiceAreas: { deleteMany: {}, create: practiceAreas.map((a) => ({ practiceAreaId: a.id })) },
        },
        include: REGISTRATIONS,
      });
    });
    return flatten(row);
  }

  /** An admin's decision — only the fields it touches. Approving a UK application also records the
   * jurisdictions the admin confirmed. Returns the admin queue's row. */
  /** Records the application's first verification, once (verify before plan, PlanGateSvc). Returns
   * whether this call was the one that recorded it. */
  static async markFirstVerified(userId: string, at: Date): Promise<boolean> {
    const { count } = await prisma.lawyerClientProfile.updateMany({ where: { userId, firstVerifiedAt: null }, data: { firstVerifiedAt: at } });
    return count > 0;
  }

  static async setVerification(
    userId: string,
    data: Pick<LawyerClientProfile, "verificationStatus" | "verificationNote" | "verifiedAt">,
    confirmedJurisdictions?: string[]
  ) {
    const row = await prisma.lawyerClientProfile.update({
      where: { userId },
      data: {
        ...data,
        ...(confirmedJurisdictions
          ? { ukRegistration: { upsert: { create: { qualifiedJurisdictions: confirmedJurisdictions }, update: { qualifiedJurisdictions: confirmedJurisdictions } } } }
          : {}),
      },
      include: ADMIN_ROW_INCLUDE,
    });
    return flatten(row);
  }

  /** The admin queue (#506) for one site and status, newest submission first, so the latest is on
   * the first page instead of at the end of the list. */
  static async listForAdmin({ country, status, page, limit }: { country: LawyerCountry; status: LawyerVerificationStatus; page: number; limit: number }) {
    const where = { country, verificationStatus: status };
    const [rows, total] = await prisma.$transaction([
      prisma.lawyerClientProfile.findMany({
        where,
        include: ADMIN_ROW_INCLUDE,
        orderBy: [{ submittedAt: { sort: "desc", nulls: "last" } }, { userId: "asc" }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.lawyerClientProfile.count({ where }),
    ]);
    return { data: rows.map(flatten), total };
  }

  /** Candidates for matching (#509): one site's verified lawyers (`country`, the request's site),
   * minus anyone already excluded from this request. Accepting, not paused, enabled-by-org, capacity,
   * practice area and jurisdiction are checked in ClientRequestMatchingSvc.matches — the single source
   * of truth for the rule, so it stays unit-testable without a database. `openCount` comes from
   * countOpenForLawyers below. */
  static async findVerified(excludeUserIds: string[], country: string = "UK") {
    return LawyerProfileRepo.findVerifiedWhere({ userId: { notIn: excludeUserIds }, country });
  }

  /** One verified lawyer, on any site, as matching reads them (findVerified), or null: who a client
   * asks for by name from the marketplace. Matching then checks they're on the client's site. */
  static async findVerifiedById(userId: string, db: Prisma.TransactionClient = prisma) {
    return (await LawyerProfileRepo.findVerifiedWhere({ userId }, db))[0] ?? null;
  }

  private static async findVerifiedWhere(where: Prisma.LawyerClientProfileWhereInput, db: Prisma.TransactionClient = prisma) {
    const rows = await db.lawyerClientProfile.findMany({
      where: { ...where, verificationStatus: "VERIFIED" },
      select: {
        userId: true,
        country: true,
        acceptingRequests: true,
        enabledByOrganization: true,
        pausedUntil: true,
        capacityLimit: true,
        firstConsultationFeeMinor: true,
        practiceAreas: { select: { practiceArea: { select: { caseArea: true, isActive: true } } } },
        ukRegistration: { select: { qualifiedJurisdictions: true } },
      },
    });
    const openCounts = await LawyerProfileRepo.countOpenForLawyers(rows.map((r) => r.userId), db);
    return rows.map(({ ukRegistration, practiceAreas, ...r }) => ({
      ...r,
      practiceAreas: practiceAreas.map((a) => a.practiceArea),
      qualifiedJurisdictions: ukRegistration?.qualifiedJurisdictions ?? [],
      openCount: openCounts.get(r.userId) ?? 0,
    }));
  }

  /** The client app's lawyer marketplace (ClientLawyerSvc): one site's verified lawyers (the
   * client's), with what the client sees of them and what availability is checked on
   * (ClientRequestMatchingSvc.isAvailable). Their firm is their organization's (a user is in at most one). */
  static async findForMarketplace(userId?: string, country: string = "UK") {
    const rows = await prisma.lawyerClientProfile.findMany({
      where: { country, verificationStatus: "VERIFIED", ...(userId ? { userId } : {}) },
      include: {
        ...REGISTRATIONS,
        user: {
          select: {
            id: true,
            name: true,
            avatar: { select: { s3Key: true } },
            organizationMemberships: { select: { organization: { select: { name: true, isPersonal: true, city: true } } } },
          },
        },
      },
    });
    const openCounts = await LawyerProfileRepo.countOpenForLawyers(rows.map((r) => r.userId));
    return rows.map((row) => ({ ...flatten(row), openCount: openCounts.get(row.userId) ?? 0 }));
  }

  /** Each lawyer's ratings from clients whose engagement with them ended (EngagementFeedback, #519):
   * the request's lawyer is the one whose claim was ENGAGED. Lawyers with none are left out. */
  static async ratingsFor(lawyerIds: string[]): Promise<Map<string, { average: number; count: number }>> {
    if (lawyerIds.length === 0) return new Map();
    const rows = await prisma.engagementFeedback.findMany({
      where: { hiddenAt: null, request: { claims: { some: { lawyerId: { in: lawyerIds }, outcome: "ENGAGED" } } } },
      select: { rating: true, request: { select: { claims: { where: { outcome: "ENGAGED" }, select: { lawyerId: true } } } } },
    });
    const sums = new Map<string, { total: number; count: number }>();
    for (const row of rows) {
      const lawyerId = row.request.claims[0]?.lawyerId;
      if (!lawyerId) continue;
      const sum = sums.get(lawyerId) ?? { total: 0, count: 0 };
      sums.set(lawyerId, { total: sum.total + row.rating, count: sum.count + 1 });
    }
    return new Map([...sums].map(([id, s]) => [id, { average: s.total / s.count, count: s.count }]));
  }

  /** Every rating clients gave this lawyer once their engagement ended (EngagementFeedback, #519),
   * newest first, with the case's areas. Shown on their marketplace profile. */
  static async feedbackFor(lawyerId: string) {
    const rows = await prisma.engagementFeedback.findMany({
      where: { hiddenAt: null, request: { claims: { some: { lawyerId, outcome: "ENGAGED" } } } },
      select: { rating: true, comment: true, createdAt: true, request: { select: { case: { select: { caseAreas: true } } } } },
      orderBy: { createdAt: "desc" },
    });
    return rows.map((r) => ({ rating: r.rating, comment: r.comment, createdAt: r.createdAt, caseAreas: r.request.case.caseAreas }));
  }

  /** How many open client requests (#514) each of these lawyers is holding: one they've joined and
   * not yet left (an open claim, on a ROUTED or CONFIRMED request; several lawyers in phase 5), or
   * one they're engaged on (ENGAGED; CLOSED doesn't count, even though the claim's outcome stays
   * ENGAGED). A claim that ended any other way isn't counted. Used by ClientRequestMatchingSvc.matches
   * for the capacity rule. */
  static async countOpenForLawyers(lawyerIds: string[], db: Prisma.TransactionClient = prisma): Promise<Map<string, number>> {
    if (lawyerIds.length === 0) return new Map();
    const rows = await db.clientRequestClaim.groupBy({
      by: ["lawyerId"],
      where: {
        lawyerId: { in: lawyerIds },
        OR: [
          { outcome: null, request: { status: { in: ["ROUTED", "CONFIRMED"] } } },
          { outcome: "ENGAGED", request: { status: "ENGAGED" } },
        ],
      },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.lawyerId, r._count._all]));
  }

  /** Where to email these lawyers (#510's client request emails). */
  static async findEmails(userIds: string[]) {
    if (userIds.length === 0) return [];
    return prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, email: true } });
  }

  /** The lawyer's role and the tenant they work on: their organization's, else their own. */
  static async findLawyerTenant(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        role: true,
        tenant: { select: { code: true } },
        organizationMemberships: { select: { organization: { select: { tenant: { select: { code: true } } } } } },
      },
    });
    if (!user) return null;
    return { role: user.role, tenantCode: user.organizationMemberships[0]?.organization.tenant.code ?? user.tenant?.code ?? null };
  }
}

import type { LawyerInvite, Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import type { LawyerInviteViewStatus } from "../constants/lawyer-invite.constants";

/** What the admin list shows of an invite, and of the lawyer who accepted it. */
const ADMIN_ROW_INCLUDE = {
  tenant: { select: { code: true } },
  invitedBy: { select: { id: true, name: true, email: true } },
  acceptedBy: {
    select: {
      id: true,
      name: true,
      planTrialEndsAt: true,
      clientRequestProfile: { select: { submittedAt: true, verificationStatus: true } },
    },
  },
} satisfies Prisma.LawyerInviteInclude;

export type AdminLawyerInviteRow = Prisma.LawyerInviteGetPayload<{ include: typeof ADMIN_ROW_INCLUDE }>;

/** The where clause for one status as the admin sees it: EXPIRED and PENDING are both stored as
 * PENDING, told apart by expiresAt. */
function statusWhere(status: LawyerInviteViewStatus, now: Date): Prisma.LawyerInviteWhereInput {
  if (status === "PENDING") return { status: "PENDING", expiresAt: { gt: now } };
  if (status === "EXPIRED") return { status: "PENDING", expiresAt: { lte: now } };
  return { status };
}

/** Admin invitations to lawyers (LawyerInviteSvc). `email` is always normalized by the caller. */
export default class LawyerInviteRepo {
  /** A new invite, revoking any earlier one to the same address on the same site in the same
   * transaction, so only the newest link works. */
  static async create(data: {
    email: string;
    tenantId: string;
    tokenHash: string;
    trialDays: number;
    expiresAt: Date;
    invitedById: string;
    note: string | null;
  }, now: Date) {
    return prisma.$transaction(async (tx) => {
      await tx.lawyerInvite.updateMany({
        where: { email: data.email, tenantId: data.tenantId, status: "PENDING" },
        data: { status: "REVOKED", revokedAt: now },
      });
      return tx.lawyerInvite.create({ data: { ...data, lastSentAt: now }, include: ADMIN_ROW_INCLUDE });
    });
  }

  static async findById(id: string) {
    return prisma.lawyerInvite.findUnique({ where: { id }, include: ADMIN_ROW_INCLUDE });
  }

  static async findByTokenHash(tokenHash: string) {
    return prisma.lawyerInvite.findUnique({ where: { tokenHash }, include: { tenant: { select: { code: true, name: true } } } });
  }

  /** The invite this account accepted, if any: what makes it an invited lawyer. */
  static async findAcceptedBy(userId: string) {
    return prisma.lawyerInvite.findUnique({ where: { acceptedById: userId }, select: { id: true, trialDays: true, invitedById: true } });
  }

  /** Whether an invite to the address can still be claimed on any site. */
  static async hasLiveInvite(email: string, now: Date) {
    return !!(await prisma.lawyerInvite.findFirst({ where: { email, status: "PENDING", expiresAt: { gt: now } }, select: { id: true } }));
  }

  /** The admin list for one site, newest first. No status: every status. */
  static async listForAdmin({ tenantId, status, page, limit }: { tenantId: string; status?: LawyerInviteViewStatus; page: number; limit: number }, now: Date) {
    const where: Prisma.LawyerInviteWhereInput = { tenantId, ...(status ? statusWhere(status, now) : {}) };
    const [data, total] = await prisma.$transaction([
      prisma.lawyerInvite.findMany({ where, include: ADMIN_ROW_INCLUDE, orderBy: { createdAt: "desc" }, skip: (page - 1) * limit, take: limit }),
      prisma.lawyerInvite.count({ where }),
    ]);
    return { data, total };
  }

  /** Resend: a new token and expiry, and optionally a new trial length. Only while PENDING
   * (expired included). Null when the invite was accepted or revoked meanwhile. */
  static async rotate(id: string, data: { tokenHash: string; expiresAt: Date; trialDays?: number }, now: Date) {
    const { count } = await prisma.lawyerInvite.updateMany({
      where: { id, status: "PENDING" },
      data: {
        tokenHash: data.tokenHash,
        expiresAt: data.expiresAt,
        lastSentAt: now,
        // The new expiry gets its own reminder.
        reminderSentAt: null,
        ...(data.trialDays !== undefined ? { trialDays: data.trialDays } : {}),
      },
    });
    return count === 1 ? LawyerInviteRepo.findById(id) : null;
  }

  /** Pending invites whose link expires within `lead` ms of `now`, not yet reminded, and sent at
   * least `lead` ago (a resend restarts the clock), soonest expiry first. */
  static async findDueReminders(now: Date, lead: number, take: number) {
    return prisma.lawyerInvite.findMany({
      where: {
        status: "PENDING",
        reminderSentAt: null,
        expiresAt: { gt: now, lte: new Date(now.getTime() + lead) },
        lastSentAt: { lte: new Date(now.getTime() - lead) },
      },
      orderBy: { expiresAt: "asc" },
      take,
      include: ADMIN_ROW_INCLUDE,
    });
  }

  /** Claims the invite's reminder and gives it a new token in one step, the expiry unchanged (only
   * a hash is stored, so the reminder can't repeat the first link; that link stops working). Null
   * when another run got there first, or it was accepted, revoked, resent or has expired since. */
  static async claimReminder(id: string, tokenHash: string, now: Date) {
    const { count } = await prisma.lawyerInvite.updateMany({
      where: { id, status: "PENDING", reminderSentAt: null, expiresAt: { gt: now } },
      data: { tokenHash, reminderSentAt: now },
    });
    return count === 1 ? LawyerInviteRepo.findById(id) : null;
  }

  /** PENDING (expired included) to REVOKED. Null when it wasn't pending any more. */
  static async revoke(id: string, now: Date) {
    const { count } = await prisma.lawyerInvite.updateMany({ where: { id, status: "PENDING" }, data: { status: "REVOKED", revokedAt: now } });
    return count === 1 ? LawyerInviteRepo.findById(id) : null;
  }

  /**
   * The account that now owns `email` on the invite's site takes the invite: it becomes ACCEPTED
   * and the account is made solo and held by the plan gate until its Lawyer Application is in
   * (`verifyBeforePlan`, PlanGateSvc), both in one transaction. Conditional, so two requests at
   * once claim it once. Approval is the caller's (AuthSvc.autoApproveIfEnabled). Null when there's
   * no live invite for the address on that site.
   */
  static async claim(userId: string, email: string, tenantId: string, now: Date): Promise<LawyerInvite | null> {
    return prisma.$transaction(async (tx) => {
      const invite = await tx.lawyerInvite.findFirst({
        where: { email, tenantId, status: "PENDING", expiresAt: { gt: now } },
        orderBy: { createdAt: "desc" },
      });
      if (!invite) return null;
      const { count } = await tx.lawyerInvite.updateMany({
        where: { id: invite.id, status: "PENDING" },
        data: { status: "ACCEPTED", acceptedById: userId, acceptedAt: now },
      });
      if (count !== 1) return null;
      await tx.user.updateMany({ where: { id: userId, soloChosenAt: null }, data: { soloChosenAt: now } });
      await tx.user.update({ where: { id: userId }, data: { verifyBeforePlan: true } });
      return { ...invite, status: "ACCEPTED" as const, acceptedById: userId, acceptedAt: now };
    });
  }
}

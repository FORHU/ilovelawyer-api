import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";

export default class ClientPaymentRepo {
  /** Only the client's own. */
  static async findForUser(id: string, userId: string) {
    return prisma.clientPayment.findFirst({ where: { id, userId } });
  }

  static async findById(id: string) {
    return prisma.clientPayment.findUnique({ where: { id } });
  }

  static async findEmail(userId: string): Promise<string | null> {
    return (await prisma.user.findUnique({ where: { id: userId }, select: { email: true } }))?.email ?? null;
  }

  /**
   * Settles a PENDING payment, once: the update only matches while it's still PENDING, so a webhook
   * and the app asking at the same moment can't both apply it. Credits no longer exist, so a paid
   * payment changes nothing else. Returns whether this call settled it.
   */
  static async settle(id: string, outcome: { paid: true } | { paid: false; reason: string }): Promise<boolean> {
    const { count } = await prisma.clientPayment.updateMany({
      where: { id, status: "PENDING" },
      data: outcome.paid ? { status: "SUCCEEDED" } : { status: "FAILED", failureReason: outcome.reason },
    });
    return count === 1;
  }

  /** Records a Stripe webhook event as handled. False when it already was (a retried delivery). */
  static async recordWebhookEvent(id: string, type: string): Promise<boolean> {
    try {
      await prisma.stripeWebhookEvent.create({ data: { id, type } });
      return true;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return false;
      throw err;
    }
  }

  static async isWebhookEventRecorded(id: string): Promise<boolean> {
    return (await prisma.stripeWebhookEvent.count({ where: { id } })) > 0;
  }

  /** The client's tenant. */
  static async findTenantId(userId: string): Promise<string | null> {
    return (await prisma.user.findUnique({ where: { id: userId }, select: { tenantId: true } }))?.tenantId ?? null;
  }

}

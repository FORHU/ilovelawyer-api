import { Prisma, type SupportTicket } from "@prisma/client";
import Joi from "joi";
import prisma from "../lib/prisma";
import type { PrivacyComplaintSummary } from "../types/support-ticket";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";
import { sendEmail } from "../utils/mailer";

const DAY = 86400000;
const DELIVERY_LEASE = 15 * 60 * 1000;
const mailbox = Joi.string().email({ tlds: { allow: false } });
type Delivery = "acknowledgement" | "phRouting";
type Receipt = { id: string; createdAt: Date; privacyDueAt: Date | null };

export function privacyComplaintSummary(ticket: SupportTicket, now: Date): PrivacyComplaintSummary | null {
  if (!ticket.privacyRequesterRole || !ticket.privacyDueAt) return null;
  const remaining = ticket.privacyDueAt.getTime() - now.getTime();
  return {
    requesterRole: ticket.privacyRequesterRole === "LAWYER" ? "LAWYER" : "CLIENT",
    receivedAt: ticket.createdAt,
    dueAt: ticket.privacyDueAt,
    acknowledgedAt: ticket.privacyAcknowledgedAt,
    acknowledgementStatus: ticket.privacyAcknowledgedAt ? "ACKNOWLEDGED" : remaining <= 0 ? "OVERDUE" : remaining <= 2 * DAY ? "DUE_SOON" : "PENDING",
    routingStatus: ticket.tenantCode === "PH" ? (ticket.privacyRoutedAt ? "SENT" : "PENDING") : "NOT_REQUIRED",
  };
}

export async function submitPrivacyComplaint(userId: string, input: { message: string; requestId: string }, now = new Date()) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, email: true, name: true, tenant: { select: { code: true } } } });
  const site = user?.tenant?.code;
  if (!user || (site !== "UK" && site !== "PH") || (user.role !== "USER" && user.role !== "LAWYER")) {
    throw new HttpError("Privacy complaints are unavailable for this account.", 403);
  }
  const select = { id: true, createdAt: true, privacyDueAt: true } as const;
  let ticket: Receipt;
  try {
    // The narrative, receipt, and pending deliveries commit together.
    ticket = await prisma.supportTicket.create({
      data: {
        userId, tenantCode: site, name: user.name, email: user.email, source: "SIGNED_IN",
        privacyRequestId: input.requestId, privacyRequesterRole: user.role, privacyDueAt: new Date(now.getTime() + 30 * DAY),
        privacyAckNextAt: now, privacyRouteNextAt: site === "PH" ? now : null,
        context: { name: user.name, email: user.email, flowPath: [], page: null, caseId: null, clientRequestId: null, clientRequestStatus: null },
        createdAt: now, lastMessageAt: now, clientReadAt: now,
        messages: { create: { author: "CLIENT", authorUserId: userId, body: input.message, createdAt: now } },
      },
      select,
    });
  } catch (err) {
    if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== "P2002") {
      // A Prisma error can include the arguments to create(), including the private narrative.
      throw new HttpError("We could not record the privacy complaint. Please retry.", 503, "COMPLAINT_WRITE_FAILED");
    }
    const existing = await prisma.supportTicket.findFirst({ where: { userId, tenantCode: site, privacyRequestId: input.requestId }, select });
    if (!existing) throw new HttpError("Please retry the privacy complaint submission.", 503, "COMPLAINT_WRITE_FAILED");
    ticket = existing;
  }
  return { id: ticket.id, receivedAt: ticket.createdAt, dueAt: ticket.privacyDueAt };
}

/** Claim each kind independently. A process crash leaves a retryable lease and the same SMTP Message-ID. */
async function deliver(id: string, kind: Delivery, now: Date, transport: typeof sendEmail) {
  const routing = kind === "phRouting";
  const nextField = routing ? "privacyRouteNextAt" : "privacyAckNextAt";
  const lease = new Date(now.getTime() + DELIVERY_LEASE);
  const { count } = await prisma.supportTicket.updateMany({
    where: { id, privacyRequesterRole: { not: null }, ...(routing ? { tenantCode: "PH" } : {}), [nextField]: { lte: now } },
    data: { [nextField]: lease },
  });
  if (!count) return;
  const ticket = await prisma.supportTicket.findUnique({ where: { id }, select: { email: true, createdAt: true } });
  if (!ticket) return;
  const recipient = routing ? process.env.PH_PRIVACY_COMPLAINT_INBOX?.trim() : ticket.email;
  if (!recipient || mailbox.validate(recipient).error) return;
  try {
    await transport({
      to: recipient, messageId: `<privacy-${kind}-${id}@ilovelawyer.com>`, timeoutMs: 8000,
      subject: routing ? "A Philippine privacy complaint needs review" : "We received your privacy complaint",
      text: routing ? `Open the PH tenant's support inbox to review complaint ${id}. Received ${ticket.createdAt.toISOString()}.`
        : `We received your complaint on ${ticket.createdAt.toISOString().slice(0, 10)}. Your reference is ${id}. Our team will review it.`,
    });
  } catch {
    logger.warn("Privacy complaint email awaiting retry", { ticketId: id, kind });
    return;
  }
  await prisma.supportTicket.updateMany({
    where: { id, [nextField]: lease },
    data: { [nextField]: null, [routing ? "privacyRoutedAt" : "privacyAcknowledgedAt"]: new Date() },
  });
}

export async function deliverPrivacyComplaint(id: string, now = new Date(), transport = sendEmail) {
  await Promise.all([deliver(id, "acknowledgement", now, transport), deliver(id, "phRouting", now, transport)]);
}

export async function retryPrivacyComplaintMail(now = new Date(), transport = sendEmail) {
  for (;;) {
    const due = await prisma.supportTicket.findMany({
      where: { OR: [{ privacyAckNextAt: { lte: now } }, { privacyRouteNextAt: { lte: now } }] },
      orderBy: { createdAt: "asc" }, take: 50, select: { id: true },
    });
    for (const { id } of due) await deliverPrivacyComplaint(id, now, transport);
    if (due.length < 50) return;
  }
}

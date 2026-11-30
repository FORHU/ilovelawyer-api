import type { Prisma } from "@prisma/client";
import prisma from "../../lib/prisma";
import logger from "../../utils/logger";
import { sendEmail } from "../../utils/mailer";
import { clientOriginForSite } from "../../utils/tenant-host";

const MINUTE = 60_000;

export async function saveApprovalAlert(tx: Prisma.TransactionClient, clientId: string, caseId: string, lawyerName: string) {
  return tx.notification.create({
    data: {
      userId: clientId,
      type: "KR_CONSULTATION_APPROVED",
      title: `${lawyerName} 변호사가 상담 요청을 승인했습니다`,
      message: "담당 변호사는 이제 사건 자료, 첨부 서류 및 기존 상담 대화를 확인할 수 있습니다. 변호사의 업무 공간에 사건 사본이 생성되었으며, 상담을 종료해도 사본은 남습니다. 내 사건의 변호사 탭에서 상담 상태를 확인하세요.",
      link: `/cases/${caseId}?tab=lawyer`,
      krApprovalEmail: { create: {} },
    },
  });
}

export default class KrApprovalEmail {
  /** Claim a due email before contacting SMTP. An interrupted worker's lease expires. */
  static async deliver(notificationId: string, now = new Date()): Promise<boolean> {
    const row = await prisma.krApprovalEmail.findUnique({
      where: { notificationId },
      include: { notification: { include: { user: { select: { email: true } } } } },
    });
    if (!row || row.sentAt || row.nextAttemptAt > now) return false;
    const attempt = row.attempts + 1;
    const claim = await prisma.krApprovalEmail.updateMany({
      where: { notificationId, attempts: row.attempts, sentAt: null, nextAttemptAt: { lte: now } },
      data: { attempts: attempt, nextAttemptAt: new Date(now.getTime() + 15 * MINUTE) },
    });
    if (!claim.count) return false;
    const { user, title, message, link } = row.notification;
    try {
      const origin = clientOriginForSite("KR");
      if (!origin || !link) throw Object.assign(new Error("Missing Korean client app URL for approval email"), { code: "MISSING_KR_CLIENT_LINK" });
      await sendEmail({
        to: user.email, subject: title, text: `${title}\n\n${message}\n\n${new URL(link, origin).href}`,
        messageId: `<kr-approval-${notificationId}@ilovelawyer.com>`, timeoutMs: 10_000,
      });
    } catch (err) {
      const delay = Math.min(2 ** Math.min(attempt - 1, 8), 240) * MINUTE;
      await prisma.krApprovalEmail.updateMany({
        where: { notificationId, attempts: attempt, sentAt: null },
        data: { nextAttemptAt: new Date(Date.now() + delay) },
      });
      const errorCode = (err as NodeJS.ErrnoException)?.code ?? "MAIL_DELIVERY_ERROR";
      logger.warn("Korean approval email will retry", { notificationId, attempt, errorCode });
      return false;
    }
    await prisma.krApprovalEmail.updateMany({
      where: { notificationId, attempts: attempt, sentAt: null }, data: { sentAt: new Date() },
    });
    return true;
  }

  static async retryDue(now = new Date()): Promise<number> {
    const due = await prisma.krApprovalEmail.findMany({
      where: { sentAt: null, nextAttemptAt: { lte: now } },
      orderBy: { nextAttemptAt: "asc" }, take: 20, select: { notificationId: true },
    });
    let sent = 0;
    for (const { notificationId } of due) {
      if (await this.deliver(notificationId, now)) sent++;
    }
    return sent;
  }
}

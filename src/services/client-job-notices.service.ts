import prisma from "../lib/prisma";
import NotificationSvc from "./notification.service";
import logger from "../utils/logger";

/** Evidence files read within this long of an unread evidence notification add to it instead of
 * raising another: one bell row and one push for a batch of uploads. */
export const EVIDENCE_BATCH_MS = 10 * 60_000;

const WORDING = {
  story: {
    ko: { title: "이야기를 정리했습니다", message: "말씀하신 내용을 읽고 정리했습니다. 앱에서 확인해 보세요." },
    en: { title: "Your story is ready to review", message: "We've finished reading what you sent. Open the app to check what we understood." },
  },
  evidence: {
    ko: { title: "추가하신 파일을 읽었습니다", message: "추가하신 증거 파일을 다 읽었습니다. 사건의 파일에서 확인하세요." },
    en: { title: "Your files have been read", message: "We've finished reading the files you added. Open your case to see them." },
  },
};

/** The client who owns a client case, and their market; null for a lawyer's case or one being purged. */
async function clientCase(caseId: string): Promise<{ userId: string; korean: boolean } | null> {
  const row = await prisma.case.findFirst({
    where: { id: caseId, clientPurgeAt: null, organization: { isPersonal: true, createdBy: { role: "USER" } } },
    select: { userId: true, organization: { select: { tenant: { select: { code: true } } } } },
  });
  if (!row?.userId) return null;
  return { userId: row.userId, korean: row.organization?.tenant?.code === "KR" };
}

/** Evidence batches being written in this process, so files finishing together raise one row. */
const writingEvidence = new Set<string>();

/**
 * Notifications for the client's own long-running work: the reading of their story and of the
 * evidence files they add. A client who leaves the app while it runs finds out when it's done: in
 * the bell, and on their phone if their push choices allow it (PushPrefs; evidence is opt-in).
 * Best effort: never throws into the job that finished.
 */
export default class ClientJobNoticesSvc {
  /** The story (or the client's fix to it) has been read; it opens on the story screen. */
  static async storyRead(caseId: string): Promise<void> {
    try {
      const owner = await clientCase(caseId);
      if (!owner) return;
      const words = owner.korean ? WORDING.story.ko : WORDING.story.en;
      await NotificationSvc.create({ userId: owner.userId, type: "STORY_READY", ...words, link: `/cases/${caseId}/story` });
    } catch (err) {
      logger.warn("Client job notices: story notification failed", { err, caseId });
    }
  }

  /** An evidence file of a client case has been read. */
  static async evidenceRead(caseId: string): Promise<void> {
    if (writingEvidence.has(caseId)) return;
    writingEvidence.add(caseId);
    try {
      const owner = await clientCase(caseId);
      if (!owner) return;
      const link = `/cases/${caseId}/documents`;
      const recent = await prisma.notification.findFirst({
        where: { userId: owner.userId, type: "EVIDENCE_READY", link, isRead: false, createdAt: { gt: new Date(Date.now() - EVIDENCE_BATCH_MS) } },
        select: { id: true },
      });
      if (recent) return;
      const words = owner.korean ? WORDING.evidence.ko : WORDING.evidence.en;
      await NotificationSvc.create({ userId: owner.userId, type: "EVIDENCE_READY", ...words, link });
    } catch (err) {
      logger.warn("Client job notices: evidence notification failed", { err, caseId });
    } finally {
      writingEvidence.delete(caseId);
    }
  }
}

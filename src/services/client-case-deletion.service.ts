import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import axios from "axios";
import { TRACE_STREAM_API_KEY } from "../config";
import { caseFiles, unreferencedFile } from "../repositories/case-file-cleanup";
import IntakeChatSvc from "./intake-chat.service";
import logger from "../utils/logger";
import ClientRequestRepo from "../repositories/client-request.repository";
import { closeOpenQuotations } from "../repositories/quotation.repository";
import ClientRequestMatchingSvc from "./client-request-matching.service";
import ClientRequestNotifySvc from "./client-request-notify.service";
import HttpError from "../utils/http-error";
import GraphifyEventsSvc from "./graphify-events.service";

type Notify = Parameters<typeof ClientRequestNotifySvc.tellCaseDeleted>[0];
const missing = () => new HttpError("Case not found", 404);
const holdDays = 30;

/** Any way erasing the case's sessions can fail: the client gets a 503 they can act on rather than
 * a bare 500 (#273), and the real cause goes to the log. */
const erasureUnavailable = (message: string) => new HttpError(message, 503, "CASE_ERASURE_UNAVAILABLE");
const TRY_LATER = "We couldn't delete this case right now. Try again later.";
// Delete now has already scheduled the case (and ended any lawyer request) when erasing fails.
const SCHEDULED_INSTEAD =
  "We couldn't delete this case right now. It's scheduled for deletion in 30 days. You can restore it, or try deleting it again later.";

/** Deployment supplies every independently addressable session-owning worker. */
async function eraseRuntimeSessions(caseId: string, failure = TRY_LATER) {
  try {
    await eraseFromTargets(caseId);
  } catch (err) {
    logger.error("Case session erasure failed", { err, reason: err instanceof Error ? err.message : String(err), caseId });
    throw erasureUnavailable(failure);
  }
}

async function eraseFromTargets(caseId: string) {
  const configured = process.env.CASE_SESSION_ERASURE_TARGETS;
  if (!configured?.trim()) throw new Error("Case session erasure targets are not configured");
  const targets = configured.split(",").map(value => {
    const url = new URL(value.trim());
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
        url.pathname !== "/" || url.username || url.password || url.search || url.hash) {
      throw new Error("Invalid case session erasure target");
    }
    return url.origin;
  });
  for (const origin of new Set(targets)) {
    const response = await axios.delete(`${origin}/internal/case-sessions/${encodeURIComponent(caseId)}`, {
      headers: { "x-api-key": TRACE_STREAM_API_KEY }, timeout: 10000, maxRedirects: 0,
    });
    if (response.status !== 204) throw new Error("Case session erasure was not confirmed");
  }
}

export default class ClientCaseDeletionSvc {
  static list(organizationId: string, userId: string) {
    return prisma.case.findMany({
      where: { organizationId, userId, clientPurgeAt: { not: null } },
      select: { id: true, caseName: true, clientPurgeAt: true, clientPurgeStarted: true },
      orderBy: { clientPurgeAt: "asc" },
    });
  }

  static async schedule(organizationId: string, userId: string, id: string) {
    const now = new Date();
    const purgeAt = new Date(now.getTime() + holdDays * 86_400_000);
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${id} FOR UPDATE`;
      const item = await tx.case.findFirst({ where: { id, organizationId, userId }, select: { clientPurgeAt: true } });
      if (!item) throw missing();
      if (item.clientPurgeAt) {
        return;
      }
      const live = await ClientRequestRepo.findOpenForCase(id, tx);
      let notice: Notify | undefined;
      if (live) {
        const changed = await tx.clientRequest.updateMany({
          where: { id: live.id, status: { in: ["REQUESTED", "ROUTED", "CLAIMED", "QUOTED"] } },
          data: { status: "WITHDRAWN", withdrawnAt: now },
        });
        if (!changed.count) throw new HttpError("End the engagement before removing this case.", 409, "CASE_HAS_ACTIVE_ENGAGEMENT");
        const claims = await tx.clientRequestClaim.findMany({ where: { requestId: live.id, outcome: null }, select: { lawyerId: true } });
        await tx.clientRequestClaim.updateMany({ where: { requestId: live.id, outcome: null }, data: { outcome: "WITHDRAWN", endedAt: now } });
        await closeOpenQuotations(tx, { requestId: live.id }, "WITHDRAWN", now);
        const heldBy = claims.map(c => c.lawyerId);
        const matching = (await ClientRequestMatchingSvc.eligibleLawyerIds(live.id)).filter(id => !heldBy.includes(id));
        notice = { requestId: live.id, heldBy, matching };
      }
      await tx.case.update({ where: { id }, data: { clientPurgeAt: purgeAt, deletionNotify: notice } });
    });
  }

  static async restore(organizationId: string, userId: string, id: string) {
    const result = await prisma.case.updateMany({
      where: { id, organizationId, userId, clientPurgeAt: { gt: new Date() }, clientPurgeStarted: false },
      data: { clientPurgeAt: null, deletionNotify: Prisma.DbNull },
    });
    if (!result.count) throw missing();
  }

  static async deleteNow(organizationId: string, userId: string, id: string) {
    await this.schedule(organizationId, userId, id);
    // Before the case is marked as started: if erasing fails, it stays scheduled and can be restored.
    await eraseRuntimeSessions(id, SCHEDULED_INSTEAD);
    const now = new Date();
    const claim = await prisma.case.updateMany({
      where: { id, userId, organizationId, clientPurgeAt: { not: null } },
      data: { clientPurgeAt: now, clientPurgeStarted: true },
    });
    if (!claim.count) throw missing();
    await this.purge(id, now, { erased: true });
  }

  /** KR (#1087): deleted for good at once, never held for 30 days. The chats are erased first, so if
   * anything fails the case is left exactly as it was (archived) to try again. The caller has checked
   * it has no open lawyer request, so nothing is withdrawn and no lawyer is told. */
  static async deleteImmediately(organizationId: string, userId: string, id: string) {
    const owned = { id, organizationId, userId };
    if (!(await prisma.case.findFirst({ where: owned, select: { id: true } }))) throw missing();
    await eraseRuntimeSessions(id);
    const now = new Date();
    const claim = await prisma.case.updateMany({ where: { ...owned, clientPurgeStarted: false }, data: { clientPurgeAt: now, clientPurgeStarted: true } });
    if (!claim.count) throw missing();
    const putBack = () => prisma.case.updateMany({ where: { id }, data: { clientPurgeAt: null, clientPurgeStarted: false, deletionNotify: Prisma.DbNull } });
    try {
      await this.purge(id, now, { erased: true });
    } catch (err) {
      await putBack();
      throw err;
    }
    // purge skips a case it doesn't own (not a client's personal case): never leave it half-marked.
    if (await prisma.case.count({ where: { id } })) {
      await putBack();
      throw erasureUnavailable(TRY_LATER);
    }
  }

  static async purge(id: string, now: Date, { erased = false } = {}) {
    const due = { id, clientPurgeAt: { lte: now }, organization: { isPersonal: true }, user: { role: "USER" as const } };
    // Erase before marking it started, so a failed erasure leaves nothing half-done for the next run.
    if (!erased) {
      if (!(await prisma.case.findFirst({ where: due, select: { id: true } }))) return;
      await eraseRuntimeSessions(id);
    }
    if (!(await prisma.case.updateMany({ where: due, data: { clientPurgeStarted: true } })).count) return;
    // Anything failing from here hands the case back unstarted: the client's Delete now stays
    // available and the next run retries, instead of the case being stuck (#273).
    const notice = await this.erase(id, now, due).catch(async err => {
      await prisma.case.updateMany({ where: { id }, data: { clientPurgeStarted: false } });
      throw err;
    });
    // erase() returns null both when it skipped the case and when there was no one to notify, so ask the database.
    if (!(await prisma.case.findUnique({ where: { id }, select: { id: true } }))) GraphifyEventsSvc.casesDeleted([id]);
    if (notice) await ClientRequestNotifySvc.tellCaseDeleted(notice).catch(err => logger.error("Case deletion notification failed", { err, caseId: id }));
  }

  private static async erase(id: string, now: Date, due: Prisma.CaseWhereInput) {
    await IntakeChatSvc.forgetSession(id);
    return prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${id} FOR UPDATE`;
      const item = await tx.case.findFirst({ where: due, select: { organizationId: true, userId: true, deletionNotify: true } });
      if (!item?.userId || !item.organizationId) return null;
      if (await ClientRequestRepo.findOpenForCase(id, tx)) throw new Error("Case has an open lawyer request");
      const owned = { caseId: id, organizationId: item.organizationId };
      const artifacts = await caseFiles(tx, { id });
      const docs = await tx.document.findMany({ where: owned, select: { fileId: true } });
      const recordings = await tx.transcription.findMany({ where: owned, select: { audioFileId: true } });
      const fileIds = [...artifacts.ids, ...docs.map(d => d.fileId), ...recordings.map(a => a.audioFileId)].filter((id): id is string => !!id);
      await tx.document.deleteMany({ where: owned });
      await tx.transcription.deleteMany({ where: owned });
      await tx.consultation.deleteMany({ where: owned });
      await tx.case.delete({ where: { id } });
      for (const s3Key of artifacts.keys) {
        const stillInChat = await tx.intakeMessage.findFirst({ where: { OR: [{ audioKey: s3Key }, { replyAudioKey: s3Key }] }, select: { id: true } });
        if (stillInChat) continue;
        const voiceFile = await tx.file.upsert({ where: { s3Key }, create: { s3Key }, update: {}, select: { id: true } });
        fileIds.push(voiceFile.id);
      }
      await tx.file.updateMany({ where: { id: { in: fileIds }, ...unreferencedFile }, data: { fileStatus: "FOR_DELETION", deletedAt: now } });
      return item.deletionNotify as Notify | null;
    });
  }
}

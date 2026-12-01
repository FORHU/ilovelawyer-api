import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import axios from "axios";
import { CHAT_WONDER_API_URL, TRACE_STREAM_API_KEY } from "../config";
import { caseFiles, unreferencedFile } from "../repositories/case-file-cleanup";
import IntakeChatSvc from "./intake-chat.service";
import logger from "../utils/logger";
import ClientRequestRepo from "../repositories/client-request.repository";
import { closeOpenQuotations } from "../repositories/quotation.repository";
import ClientRequestMatchingSvc from "./client-request-matching.service";
import ClientRequestNotifySvc from "./client-request-notify.service";
import HttpError from "../utils/http-error";

type Notify = Parameters<typeof ClientRequestNotifySvc.tellCaseDeleted>[0];
const missing = () => new HttpError("Case not found", 404);
const holdDays = 30;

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
    const now = new Date();
    const claim = await prisma.case.updateMany({
      where: { id, userId, organizationId, clientPurgeAt: { not: null } },
      data: { clientPurgeAt: now, clientPurgeStarted: true },
    });
    if (!claim.count) throw missing();
    await this.purge(id, now);
  }

  static async purge(id: string, now: Date) {
    const due = { id, clientPurgeAt: { lte: now }, organization: { isPersonal: true }, user: { role: "USER" as const } };
    if (!(await prisma.case.updateMany({ where: due, data: { clientPurgeStarted: true } })).count) return;
    await axios.delete(`${CHAT_WONDER_API_URL}/internal/case-sessions/${encodeURIComponent(id)}`, {
      headers: { "x-api-key": TRACE_STREAM_API_KEY }, timeout: 10000,
    });
    await IntakeChatSvc.forgetSession(id);
    const notice = await prisma.$transaction(async tx => {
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
        const voiceFile = await tx.file.upsert({ where: { s3Key }, create: { s3Key }, update: {}, select: { id: true } });
        fileIds.push(voiceFile.id);
      }
      await tx.file.updateMany({ where: { id: { in: fileIds }, ...unreferencedFile }, data: { fileStatus: "FOR_DELETION", deletedAt: now } });
      return item.deletionNotify as Notify | null;
    });
    if (notice) await ClientRequestNotifySvc.tellCaseDeleted(notice).catch(err => logger.error("Case deletion notification failed", { err, caseId: id }));
  }
}

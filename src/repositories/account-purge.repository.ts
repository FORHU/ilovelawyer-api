import type { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import { caseFiles, unreferencedFile } from "./case-file-cleanup";
import GraphifyEventsSvc from "../services/graphify-events.service";

/** Returns the ids of the cases it deleted. */
async function purgePersonalWorkspace(tx: Prisma.TransactionClient, userId: string): Promise<string[]> {
  const organizations = await tx.organization.findMany({
    where: { createdById: userId, isPersonal: true }, select: { id: true },
  });
  const own = [{ userId, organizationId: null }, { organizationId: { in: organizations.map(row => row.id) } }];
  const cases = await tx.case.findMany({ where: { OR: own }, select: { id: true } });
  const caseId = { in: cases.map(row => row.id) };
  const consultations = await tx.consultation.findMany({ where: { OR: [...own, { caseId }] }, select: { id: true } });
  const consultationId = { in: consultations.map(row => row.id) };
  const content = { OR: [...own, { caseId }, { consultationId, caseId: null }] };
  const [documents, transcriptions, audio, generated] = await Promise.all([
    tx.document.findMany({ where: content, select: { fileId: true } }),
    tx.transcription.findMany({ where: content, select: { audioFileId: true } }),
    tx.messageAudioOverview.findMany({ where: { message: { consultationId } }, select: { audioFileId: true } }),
    tx.messageGeneratedDocument.findMany({ where: { message: { consultationId } }, select: { fileId: true } }),
  ]);
  const artifacts = await caseFiles(tx, { id: caseId });
  await tx.document.deleteMany({ where: content });
  await tx.transcription.deleteMany({ where: content });
  await tx.consultation.deleteMany({ where: { id: consultationId } });
  await tx.case.deleteMany({ where: { id: caseId } });
  const fileIds = [...artifacts.ids, ...documents.map(row => row.fileId), ...generated.map(row => row.fileId),
    ...audio.map(row => row.audioFileId), ...transcriptions.map(row => row.audioFileId)].filter((id): id is string => !!id);
  for (const s3Key of artifacts.keys) {
    const shared = await tx.intakeMessage.findFirst({ where: { OR: [{ audioKey: s3Key }, { replyAudioKey: s3Key }] }, select: { id: true } });
    if (shared) continue;
    const file = await tx.file.upsert({ where: { s3Key }, create: { s3Key }, update: {}, select: { id: true } });
    fileIds.push(file.id);
  }
  await tx.file.updateMany({
    where: { id: { in: fileIds }, ...unreferencedFile },
    data: { fileStatus: "FOR_DELETION", deletedAt: new Date() },
  });
  return cases.map(row => row.id);
}

export async function purgeAccount(userId: string, cutoff?: Date) {
  let deletedCases: string[] = [];
  const purged = await prisma.$transaction(async tx => {
    // The account lock serializes grace-period restoration and foreign-key inserts against the purge.
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
    const user = await tx.user.findUnique({ where: { id: userId }, select: { deletionRequestedAt: true, tenant: { select: { code: true } } } });
    if (!user || (cutoff && (!user.deletionRequestedAt || user.deletionRequestedAt > cutoff))) return false;
    const archive = { retentionMarket: user.tenant?.code ?? null, retainedAt: new Date(), failureReason: null };
    await tx.clientRefund.updateMany({ where: { payment: { userId } }, data: { reason: "Account closed", failureReason: null } });
    await tx.clientPayment.updateMany({ where: { userId }, data: { ...archive, caseId: null, promoCode: null } });
    await tx.accountAiTopUp.updateMany({ where: { userId }, data: archive });
    await tx.paymentPlanSubscription.updateMany({ where: { userId }, data: archive });
    deletedCases = await purgePersonalWorkspace(tx, userId);
    await tx.user.delete({ where: { id: userId } });
    return true;
  }, { timeout: 60_000 });
  // After the commit: the client document graph (ilovelawyer-graphify) drops these cases too.
  if (purged) GraphifyEventsSvc.casesDeleted(deletedCases);
  return purged;
}

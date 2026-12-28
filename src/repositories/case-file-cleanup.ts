import type { Prisma } from "@prisma/client";

/** Capture the keys whose last owner will disappear when cases are deleted. Some chat artifacts
 * survive case deletion because consultations detach, so their references remain authoritative. */
export const unreferencedFile: Prisma.FileWhereInput = {
  approvedTransfers: { none: {} }, users: { none: {} }, caseDocuments: { none: {} }, transcriptions: { none: {} },
  caseReconstructionAudio: { none: {} }, caseReconstructionTableRead: { none: {} },
  audioOverviews: { none: {} }, caseBriefExports: { none: {} }, generatedDocuments: { none: {} },
};

export async function caseFiles(tx: Prisma.TransactionClient, where: Prisma.CaseWhereInput) {
  const cases = await tx.case.findMany({ where, select: { id: true } });
  const caseId = { in: cases.map(c => c.id) };
  const [briefs, audio, recon, generated, voice, accountVoice] = await Promise.all([
    tx.caseBriefExport.findMany({ where: { caseId }, select: { fileId: true } }),
    tx.messageAudioOverview.findMany({ where: { caseId }, select: { audioFileId: true } }),
    tx.caseReconstruction.findMany({ where: { caseId }, select: { audioFileId: true, tableReadFileId: true } }),
    tx.messageGeneratedDocument.findMany({ where: { message: { consultation: { caseId } } }, select: { fileId: true } }),
    tx.intakeMessage.findMany({ where: { caseId, OR: [{ audioKey: { not: null } }, { replyAudioKey: { not: null } }] },
      select: { caseId: true, audioKey: true, replyAudioKey: true } }),
    tx.clientConversationTurn.findMany({ where: { conversation: { caseId }, accountAudioKey: { not: null } },
      select: { accountAudioKey: true, conversation: { select: { caseId: true } } } }),
  ]);
  const ids = [...briefs.map(b => b.fileId), ...audio.map(a => a.audioFileId),
    ...recon.flatMap(r => [r.audioFileId, r.tableReadFileId]), ...generated.map(g => g.fileId)].filter((id): id is string => !!id);
  const keys = new Set(voice.flatMap(m => [m.audioKey, m.replyAudioKey].filter((k): k is string => !!k && k.startsWith(`voice-messages/${m.caseId}/`) && !k.includes(".."))));
  for (const { accountAudioKey, conversation } of accountVoice) {
    if (accountAudioKey?.startsWith(`voice-messages/${conversation.caseId}/`) && !accountAudioKey.includes("..")) keys.add(accountAudioKey);
  }
  return { ids, keys };
}

export async function flagCaseFiles(tx: Prisma.TransactionClient, where: Prisma.CaseWhereInput) {
  const { ids, keys } = await caseFiles(tx, where);
  const deletedAt = new Date();
  await tx.file.updateMany({ where: { id: { in: ids } }, data: { fileStatus: "FOR_DELETION", deletedAt } });
  for (const s3Key of keys) await tx.file.upsert({ where: { s3Key },
    create: { s3Key, fileStatus: "FOR_DELETION", deletedAt }, update: { fileStatus: "FOR_DELETION", deletedAt } });
}

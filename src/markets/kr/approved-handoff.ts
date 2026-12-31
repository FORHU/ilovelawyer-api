import { extname } from "node:path";
import { Prisma } from "@prisma/client";
import prisma from "../../lib/prisma";
import DocumentExtractionQueue from "../../queues/document-extraction.queue";
import { assertCaseFilingReviewed } from "../../services/client-filing-audit.service";
import CaseCopySvc from "../../services/case-copy.service";
import HttpError from "../../utils/http-error";
import CaseAccess from "../../utils/case-access";
import { s3UrlForKey } from "../../utils/s3";
import { caseScope, scopeWhere } from "../../utils/workspace";
import { unpack, type SnapshotContext, type TransferMetadata, type TransferStatus } from "./approved-handoff-capture";

const recoverable = ["PENDING", "COPY_FAILED"];
function absentObject(error: unknown) {
  const e = error as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } } | null;
  if (e?.name === "NoSuchBucket" || e?.Code === "NoSuchBucket") return false;
  return e?.$metadata?.httpStatusCode === 404 || ["NoSuchKey", "NotFound"].some((name) => e?.name === name || e?.Code === name);
}

/** A transaction serializes competing workers for one source, never for an entire case.
 * Its stable destination key also makes replay safe after S3 succeeds but SQL rolls back. */
async function transfer(caseId: string, id: string) {
  const documentId = await prisma.$transaction(
    async (tx) => {
      const locked = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM "ApprovedHandoffTransfer" WHERE id=${id} AND "caseId"=${caseId} AND status IN ('PENDING','COPY_FAILED') FOR UPDATE SKIP LOCKED`;
      if (!locked.length) return;
      const row = await tx.approvedHandoffTransfer.findUniqueOrThrow({
        where: { id },
        include: { handoff: { select: { case: { select: { userId: true, organizationId: true, copiedFromCaseId: true } } } } },
      });
      const owner = row.handoff.case;
      if (owner.copiedFromCaseId) await assertCaseFilingReviewed(owner.copiedFromCaseId, tx);
      if (!owner.userId) throw new Error("Approved case has no lawyer");
      const original = unpack<TransferMetadata>(row.metadata, "metadata");
      const key = `documents/cases/${caseId}/approved/${row.destinationId}${extname(original.key)}`;
      let status: TransferStatus = "AVAILABLE";
      try {
        if (original.versionId !== undefined) {
          if (!original.versionId || original.versionId === "null") throw new Error("Missing immutable version");
          await tx.$queryRaw`SELECT id FROM "Document" WHERE id = ${original.sourceDocumentId} FOR SHARE`;
          await tx.$queryRaw`SELECT id FROM "File" WHERE id = ${row.sourceFileId} FOR SHARE`;
          const source = await tx.document.findFirst({where: { id: original.sourceDocumentId, status: "ACTIVE", fileId: row.sourceFileId, file: {deletedAt: null, OR: [{fileStatus:null}, {fileStatus:{not:"FOR_DELETION"}}], s3Key: original.key} }, select: {id:true}});
          if (!source) status = "MISSING";
          else await CaseCopySvc.copyObject(original.key, key, original.versionId);
        } else await CaseCopySvc.copyObject(original.key, key);
      } catch (error) {
        status = absentObject(error) ? "MISSING" : "COPY_FAILED";
      }
      if (status === "AVAILABLE") {
        const file = await tx.file.create({ data: { s3Key: key, filename: original.filename, fileUrl: s3UrlForKey(key) } });
        await tx.document.create({
          data: {
            id: row.destinationId,
            caseId,
            userId: owner.userId,
            organizationId: owner.organizationId,
            copiedFromId: original.sourceDocumentId,
            fileId: file.id,
            name: original.name,
            category: original.category,
            documentType: original.documentType,
            fileSize: original.fileSize,
            mimeType: original.mimeType,
          },
        });
      }
      const release = status !== "COPY_FAILED";
      await tx.approvedHandoffTransfer.update({ where: { id }, data: { status, ...(release && { sourceFileId: null }) } });
      if (release && row.sourceFileId)
        await tx.file.updateMany({
          where: { id: row.sourceFileId, approvedTransfers: { none: {} }, caseDocuments: { none: {} } },
          data: { fileStatus: "FOR_DELETION", deletedAt: new Date() },
        });
      return status === "AVAILABLE" ? row.destinationId : null;
    },
    { timeout: 60_000 },
  );
  if (documentId) DocumentExtractionQueue.enqueueMany([documentId]);
}

export async function deliverApprovedHandoff(caseId: string) {
  const pending = await prisma.approvedHandoffTransfer.findMany({
    where: { caseId, status: { in: recoverable } },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  // Bound object-store concurrency independently of the number of evidence items.
  for (let i = 0; i < pending.length; i += 3) await Promise.all(pending.slice(i, i + 3).map((row) => transfer(caseId, row.id)));
}

/** How many of the client's documents never reached this lawyer's case (ilovelawyer-client#316):
 * the count recorded when it was seeded or captured, plus any approved transfer that has since
 * failed to copy or found its original gone. Null when nothing was recorded: a case not built from
 * a client's, or one built before the count existed (its snapshot can't say which files it left
 * behind, so a partial number would understate it). */
export async function unsharedClientDocumentCount(caseId: string, recorded: number | null) {
  if (recorded === null) return null;
  return recorded + (await prisma.approvedHandoffTransfer.count({ where: { caseId, status: { in: ["COPY_FAILED", "MISSING"] } } }));
}

export async function approvedHandoff(caseId: string, userId: string, retrySource?: string) {
  const owned = await CaseAccess.loadAccessibleCase(caseId, userId);
  if (owned.copiedFromCaseId) await assertCaseFilingReviewed(owned.copiedFromCaseId);
  if (retrySource !== undefined) {
    await CaseAccess.assertCanEdit(caseId, userId);
    const snapshot = await prisma.approvedHandoff.findUnique({ where: { caseId }, select: { context: true } });
    const item =
      snapshot && unpack<SnapshotContext>(snapshot.context, "context").sources.find((source) => source.id === retrySource);
    if (!item) throw new HttpError("Snapshot item not found", 404);
    if (!item.transferId) throw new HttpError("This original is unavailable for transfer", 409);
    await transfer(caseId, item.transferId);
  }
  return prisma.$transaction(
    async (tx) => {
      const snapshot = await tx.approvedHandoff.findUnique({
        where: { caseId },
        include: { transfers: { select: { id: true, status: true, destinationId: true } } },
      });
      if (!snapshot) return null;
      const context = unpack<SnapshotContext>(snapshot.context, "context");
      const mapped = new Map(snapshot.transfers.map((row) => [row.id, row]));
      const available = new Set(
        (
          await tx.document.findMany({
            where: {
              caseId,
              ...scopeWhere(caseScope(owned)),
              status: "ACTIVE",
              id: { in: snapshot.transfers.filter((row) => row.status === "AVAILABLE").map((row) => row.destinationId) },
              file: { s3Key: { not: null }, deletedAt: null, fileStatus: { not: "FOR_DELETION" } },
            },
            select: { id: true },
          })
        ).map((d) => d.id),
      );
      return {
        capturedAt: snapshot.capturedAt.toISOString(),
        events: context.events,
        sources: context.sources.map(({ transferId, ...item }) => {
          const row = transferId ? mapped.get(transferId) : undefined;
          const documentId = row && available.has(row.destinationId) ? row.destinationId : null;
          const status = row?.status === "AVAILABLE" && !documentId ? "MISSING" : row?.status ?? item.status;
          return { ...item, status, documentId };
        }),
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/** The pre-existing engagement package may show the live interview while engaged. Its
 * document links must use the same approved membership and lawyer-owned bytes as the snapshot. */
export async function handoffPackageDocuments(caseId: string | null, userId: string, sourceCaseId: string) {
  const mapping = new Map<string, string>();
  if (!caseId) return { documents: [], mapping };
  const owned = await CaseAccess.loadAccessibleCase(caseId, userId);
  if (owned.copiedFromCaseId !== sourceCaseId) return { documents: [], mapping };
  const snapshot = await approvedHandoff(caseId, userId);
  const byDestination = new Map(
    snapshot?.sources
      .filter((source) => source.kind === "DOCUMENT" && source.documentId)
      .map((source) => [source.documentId, source]),
  );
  // Old approvals copied the original file identity onto an independent lawyer document.
  // Its copiedFromId is all that survives about membership. Never rebuild it from today's client case.
  const docs = await prisma.document.findMany({
    where: {
      caseId,
      ...scopeWhere(caseScope(owned)),
      status: "ACTIVE",
      copiedFromId: { not: null },
      ...(snapshot
        ? { id: { in: [...byDestination.keys()].filter((id): id is string => !!id) } }
        : { ragStatus: { not: "FAILED" as const } }),
      file: { s3Key: { not: null }, deletedAt: null, fileStatus: { not: "FOR_DELETION" } },
    },
    include: { file: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const documents = docs.flatMap((doc) => {
    if (!doc.file?.s3Key || !doc.copiedFromId) return [];
    const frozen = byDestination.get(doc.id);
    mapping.set(doc.copiedFromId, doc.id);
    return [
      {
        id: doc.id,
        name: frozen?.label ?? doc.name,
        status: doc.ragStatus,
        category: doc.category,
        url: `/api/auth/approved-original/${encodeURIComponent(caseId)}/${encodeURIComponent(doc.id)}`,
        note: frozen?.note ?? null,
        noteBy: frozen?.noteBy ?? null,
        noteDisposition: frozen?.noteDisposition ?? null,
      },
    ];
  });
  return { documents, mapping };
}

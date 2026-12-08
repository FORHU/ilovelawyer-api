import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import type { EngagementEvidenceShare, Prisma } from "@prisma/client";
import type { Request, Response } from "express";
import prisma from "../lib/prisma";
import { approvalPermissions, krSharingVersion } from "../markets/kr/consultation";
import CaseAccess from "../utils/case-access";
import { contentDisposition } from "../utils/content-disposition";
import HttpError from "../utils/http-error";
import { evidenceSharingEnabled, studioEvidenceEnabled, supportsExplicitEvidence } from "../utils/engagement-evidence-policy";
import { getOriginalStream, headOriginal } from "../utils/s3";
import { readDisclosure } from "./consultation-disclosure.service";
import { presentClientEvent } from "./client-timeline.service";
import SecurityAuditSvc from "./security-audit.service";

export type EvidenceActor = {
  side: "CLIENT" | "LAWYER";
  userId: string;
  organizationId: string | null;
  tenantCode: string;
};

const notFound = () => new HttpError("Evidence not found", 404, "EVIDENCE_NOT_FOUND");
const stale = () => new HttpError("Select the current file version and try again", 409, "EVIDENCE_REVISION_STALE");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const safeInline = (mime: string) => /^(?:application\/pdf|image\/(?:png|jpeg|webp|gif)|text\/plain)$/i.test(mime);

async function evidenceDateOf(db: Prisma.TransactionClient, caseId: string, documentId: string) {
  const event = await db.clientTimelineEvent.findUnique({
    where: { caseId_id: { caseId, id: documentId } }, include: { links: true },
  });
  if (!event || event.origin !== "CLIENT" || !event.links.some(link => link.kind === "DOCUMENT" && link.itemId === documentId)) return null;
  return presentClientEvent(event).date;
}

const documentScope = (caseId: string, organizationId: string) => ({
  caseId, organizationId, status: "ACTIVE" as const, ragStatus: { not: "FAILED" as const },
  file: { deletedAt: null, fileStatus: "ACTIVE" as const },
});

async function activeEngagement(actor: EvidenceActor, requestId: string, claimId?: string, db: Prisma.TransactionClient = prisma) {
  if (!evidenceSharingEnabled(actor.tenantCode)) return null;
  const request = await db.clientRequest.findFirst({
    where: {
      id: requestId, status: "ENGAGED", requestedLawyerId: { not: null },
      ...(actor.side === "CLIENT" && { clientId: actor.userId }),
      case: { status: "ACTIVE", clientPurgeAt: null, organization: { tenant: { code: actor.tenantCode } } },
      client: { tenant: { code: actor.tenantCode } },
    },
    select: {
      id: true, caseId: true, clientId: true, tenantId: true, requestedLawyerId: true,
      consentVersion: true, disclosure: true, case: { select: { organizationId: true, organization: { select: { tenantId: true } } } },
      sharingConsents: { select: { lawyerId: true, purpose: true, version: true } },
      claims: {
        where: { outcome: "ENGAGED" },
        select: { id: true, lawyerId: true, organizationId: true, lawyerCaseId: true },
        take: 2,
      },
    },
  });
  const claim = request?.claims[0];
  const sourceOrganization = request?.case.organizationId;
  const tenantId = request?.case.organization?.tenantId;
  if (!request || !claim?.lawyerCaseId || request.claims.length !== 1 || (claimId && claim.id !== claimId) || !sourceOrganization || !tenantId ||
      (request.tenantId !== null && request.tenantId !== tenantId) || claim.lawyerId !== request.requestedLawyerId) return null;
  if (actor.side === "CLIENT" && actor.organizationId !== sourceOrganization) return null;
  if (actor.side === "LAWYER" && (actor.userId !== claim.lawyerId || actor.organizationId !== claim.organizationId)) return null;
  if (!supportsExplicitEvidence(actor.tenantCode, request.consentVersion, !!request.disclosure)) return null;
  if (actor.tenantCode === "KR") {
    const version = krSharingVersion(!!request.disclosure);
    if (!approvalPermissions.every(({ purpose }) =>
      request.sharingConsents.some(receipt => receipt.lawyerId === claim.lawyerId && receipt.purpose === purpose && receipt.version === version))) return null;
  }
  if (request.disclosure && readDisclosure(request.disclosure).lawyerId !== claim.lawyerId) return null;

  const matter = await db.case.findFirst({
    where: {
      id: claim.lawyerCaseId, copiedFromCaseId: request.caseId, status: "ACTIVE",
      ...(claim.organizationId
        ? { organizationId: claim.organizationId, organization: { tenantId } }
        : { organizationId: null, userId: claim.lawyerId, user: { tenantId } }),
      ...(actor.side === "LAWYER" && CaseAccess.visibleWhere(actor.userId)),
    },
    select: { id: true },
  });
  return matter ? { ...request, claim, sourceOrganization } : null;
}

type Engagement = NonNullable<Awaited<ReturnType<typeof activeEngagement>>>;
const attachmentWithDocument = {
  message: { select: { claimId: true, documentId: true, author: { select: { id: true, name: true, username: true } } } },
  sourceFile: { select: { id: true, s3Key: true, deletedAt: true, fileStatus: true } },
} as const;

const revisionId = (documentId: string, fileId: string, key: string, storageVersion: string) =>
  digest([documentId, fileId, key, storageVersion]);

async function versionHead(key: string, versionId?: string) {
  return headOriginal(key, versionId).catch(error => {
    if ([404, 405].includes(error?.$metadata?.httpStatusCode)) return null;
    throw new HttpError("Evidence storage is unavailable", 503, "EVIDENCE_STORAGE_UNAVAILABLE");
  });
}

async function currentRevision(document: { id: string; file: { id: string; s3Key: string | null } | null }) {
  const key = document.file?.s3Key;
  if (!key || !document.file) return null;
  const object = await versionHead(key);
  if (!object?.versionId || object.versionId === "null" || object.length === undefined) return null;
  return { key, versionId: object.versionId, sizeBytes: object.length,
    id: revisionId(document.id, document.file.id, key, object.versionId), fileId: document.file.id };
}

function belongsTo(share: EngagementEvidenceShare, engagement: Engagement) {
  return share.requestId === engagement.id && share.senderId === engagement.clientId &&
    share.recipientId === engagement.claim.lawyerId && share.consentVersion === engagement.consentVersion;
}

async function resolveShare(engagement: Engagement, shareId: string) {
  const share = await prisma.engagementEvidenceShare.findFirst({
    where: { id: shareId, requestId: engagement.id, message: { claimId: engagement.claim.id } },
    include: attachmentWithDocument,
  });
  if (!share || !belongsTo(share, engagement)) return null;
  const doc = share.message.documentId && await prisma.document.findFirst({
    where: { id: share.message.documentId, caseId: engagement.caseId, organizationId: engagement.sourceOrganization, status: "ACTIVE" },
    select: { id: true },
  });
  const file = share.sourceFile;
  const key = file?.s3Key;
  const versionId = share.storageVersionId;
  if (!doc || !file || !key || file.deletedAt || file.fileStatus !== "ACTIVE" ||
      revisionId(doc.id, file.id, key, versionId) !== share.revisionId) return { share, doc: null, revision: null };
  const data = await versionHead(key, versionId);
  const revision = data?.versionId === versionId && data.length !== undefined ? { key, versionId, sizeBytes: data.length } : null;
  return { share, doc, revision };
}

const unavailable = (share: EngagementEvidenceShare) => ({
  shareId: share.id, messageId: share.messageId, revisionId: share.revisionId,
  filename: null, contentType: null, sizeBytes: null, evidenceDate: null,
  sharedAt: share.createdAt.toISOString(), sharedBy: null, availability: "unavailable" as const, actions: [] as string[],
});

async function attachment(engagement: Engagement, shareId: string) {
  const result = await resolveShare(engagement, shareId);
  if (!result) return null;
  const { share, doc, revision } = result;
  if (!doc || !revision) return unavailable(share);
  const author = share.message.author;
  const contentType = share.contentType;
  return {
    ...unavailable(share), filename: share.filename, contentType, evidenceDate: share.evidenceDate,
    sizeBytes: revision.sizeBytes, sharedBy: author ? { id: author.id, name: author.name ?? author.username } : null,
    availability: "available" as const, actions: safeInline(contentType) ? ["open", "download"] : ["download"],
  };
}

export default class EngagementEvidenceSvc {
  static async scope(actor: EvidenceActor, requestId: string, claimId?: string) {
    return activeEngagement(actor, requestId, claimId);
  }

  static async picker(actor: EvidenceActor, requestId: string, limit: number, cursor?: string) {
    const engagement = await activeEngagement(actor, requestId);
    if (!engagement || actor.side !== "CLIENT") throw notFound();
    const docs = await prisma.document.findMany({
      where: { ...documentScope(engagement.caseId, engagement.sourceOrganization), ...(cursor && { id: { gt: cursor } }) },
      take: limit + 1, orderBy: { id: "asc" }, include: { file: true },
    });
    const page = docs.slice(0, limit);
    const rows = await Promise.all(page.map(async doc => {
      const revision = await currentRevision(doc);
      return revision && { documentId: doc.id, revisionId: revision.id, filename: doc.name,
        evidenceDate: await evidenceDateOf(prisma, engagement.caseId, doc.id) };
    }));
    return { items: rows.filter(row => row !== null), nextCursor: docs.length > limit ? page.at(-1)?.id : null };
  }

  static async create(actor: EvidenceActor, requestId: string, claimId: string, input: {
    documentId: string; expectedRevisionId: string; key: string; body: string; sealedBody: string;
  }) {
    if (actor.side !== "CLIENT" || !evidenceSharingEnabled(actor.tenantCode)) throw notFound();
    return prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "ClientRequest" WHERE id = ${requestId} AND "clientId" = ${actor.userId} FOR UPDATE`;
      const engagement = await activeEngagement(actor, requestId, claimId, tx);
      if (!engagement) throw notFound();
      const inputDigest = digest([claimId, input.documentId, input.expectedRevisionId, input.body]);
      const prior = await tx.engagementEvidenceShare.findUnique({
        where: { requestId_senderId_idempotencyKey: { requestId, senderId: actor.userId, idempotencyKey: input.key } },
      });
      if (prior) {
        if (prior.inputDigest !== inputDigest || !belongsTo(prior, engagement)) {
          throw new HttpError("Use a new key for a different share", 409, "EVIDENCE_KEY_CONFLICT");
        }
        return { share: prior, created: false };
      }
      await tx.$queryRaw`SELECT id FROM "Document" WHERE id = ${input.documentId} AND "caseId" = ${engagement.caseId} FOR UPDATE`;
      const doc = await tx.document.findFirst({
        where: { id: input.documentId, ...documentScope(engagement.caseId, engagement.sourceOrganization) },
        include: { file: true },
      });
      if (!doc) throw notFound();
      const revision = await currentRevision(doc);
      if (!revision || revision.id !== input.expectedRevisionId) throw stale();
      const stored = await versionHead(revision.key, revision.versionId);
      if (stored?.versionId !== revision.versionId || stored.length !== revision.sizeBytes) throw stale();
      const evidenceDate = await evidenceDateOf(tx, engagement.caseId, doc.id);
      const message = await tx.engagementMessage.create({
        data: { requestId, claimId, authorId: actor.userId, side: "CLIENT", body: input.sealedBody, documentId: doc.id },
      });
      const share = await tx.engagementEvidenceShare.create({
        data: {
          messageId: message.id, requestId, senderId: actor.userId, recipientId: engagement.claim.lawyerId,
          consentVersion: engagement.consentVersion, revisionId: revision.id, sourceFileId: revision.fileId,
          storageVersionId: revision.versionId, filename: doc.name, contentType: doc.mimeType ?? "application/octet-stream",
          evidenceDate, idempotencyKey: input.key, inputDigest,
          createdAt: message.createdAt,
        },
      });
      await tx.clientRequestClaim.update({ where: { id: claimId }, data: { clientReadAt: message.createdAt } });
      return { share, created: true };
    });
  }

  static async attachment(engagement: Engagement | null, shareId: string) {
    if (!engagement) return null;
    return attachment(engagement, shareId).catch(error => {
      if (error instanceof HttpError && error.statusCode === 503) return null;
      throw error;
    });
  }

  static async list(actor: EvidenceActor, requestId: string, limit: number, cursor?: string) {
    const engagement = await activeEngagement(actor, requestId);
    if (!engagement) throw notFound();
    const scope = { requestId, message: { claimId: engagement.claim.id } };
    const after = cursor && await prisma.engagementEvidenceShare.findFirst({ where: { ...scope, id: cursor } });
    if (cursor && !after) throw notFound();
    const shares = await prisma.engagementEvidenceShare.findMany({
      where: { ...scope, ...(after && { OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }] }) },
      take: limit + 1, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    const page = shares.slice(0, limit);
    const rows = await Promise.all(page.map(share => attachment(engagement, share.id)));
    return { items: rows.filter(row => row !== null), nextCursor: shares.length > limit ? page.at(-1)?.id : null };
  }

  static async listForMatter(actor: EvidenceActor, matterId: string, limit: number, cursor?: string) {
    if (actor.side !== "LAWYER" || !studioEvidenceEnabled(actor.tenantCode)) throw notFound();
    const claims = await prisma.clientRequestClaim.findMany({
      where: {
        lawyerCaseId: matterId, lawyerId: actor.userId, organizationId: actor.organizationId,
        outcome: "ENGAGED", request: { status: "ENGAGED" },
      },
      select: { id: true, requestId: true },
      take: 2,
    });
    if (claims.length !== 1) throw notFound();
    const claim = claims[0];
    const engagement = await activeEngagement(actor, claim.requestId, claim.id);
    if (!engagement || engagement.claim.lawyerCaseId !== matterId) throw notFound();

    // Send deduplicates retries by key. Studio also collapses separate sends of the same revision.
    const revisions = await prisma.engagementEvidenceShare.groupBy({
      by: ["revisionId"],
      where: {
        requestId: engagement.id, senderId: engagement.clientId, recipientId: actor.userId,
        consentVersion: engagement.consentVersion, message: { claimId: claim.id },
        ...(cursor && { revisionId: { gt: cursor } }),
      },
      _min: { id: true },
      orderBy: { revisionId: "asc" },
      take: limit + 1,
    });
    const page = revisions.slice(0, limit);
    const rows = await Promise.all(page.map(row => attachment(engagement, row._min.id!)));
    const current = await activeEngagement(actor, claim.requestId, claim.id);
    if (current?.claim.lawyerCaseId !== matterId || current.consentVersion !== engagement.consentVersion) throw notFound();
    return {
      items: rows.flatMap(row => row?.availability === "available" ? [{ ...row, requestId: engagement.id }] : []),
      nextCursor: revisions.length > limit ? page.at(-1)?.revisionId : null,
    };
  }

  static async stream(actor: EvidenceActor, req: Request, res: Response) {
    const engagement = await activeEngagement(actor, req.params.id);
    if (!engagement) throw notFound();
    const result = await resolveShare(engagement, req.params.shareId);
    if (!result?.doc || !result.revision) throw notFound();
    const { doc, revision } = result;
    const range = req.headers.range;
    if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) throw new HttpError("Invalid byte range", 416);
    const mime = result.share.contentType;
    const inline = safeInline(mime);
    const disposition = contentDisposition(result.share.filename);
    const headers = {
      "Cache-Control": "private, no-store", "Accept-Ranges": "bytes", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "Content-Type": mime,
      "Content-Disposition": inline && req.query.download !== "1" ? disposition.replace(/^attachment/, "inline") : disposition,
    };
    if (req.method === "HEAD" && !range) {
      res.status(200).set(headers).set("Content-Length", String(revision.sizeBytes)).end();
      return;
    }
    const stream = await getOriginalStream(revision.key, range, revision.versionId).catch(error => {
      if (error?.$metadata?.httpStatusCode === 404) throw notFound();
      if (error?.$metadata?.httpStatusCode === 416) throw new HttpError("Range not satisfiable", 416);
      throw new HttpError("Evidence storage is unavailable", 503, "EVIDENCE_STORAGE_UNAVAILABLE");
    });
    await SecurityAuditSvc.record({
      action: "file.accessed", actorId: actor.userId, organizationId: actor.organizationId,
      targetType: "document", targetId: doc.id, caseId: engagement.caseId,
      payload: { via: "engagement_evidence", shareId: result.share.id },
    });
    res.status(stream.range ? 206 : 200).set(headers);
    if (stream.length !== undefined) res.set("Content-Length", String(stream.length));
    if (stream.range) res.set("Content-Range", stream.range);
    if (req.method === "HEAD") {
      stream.body.destroy();
      res.end();
      return;
    }
    await pipeline(stream.body, res);
  }
}

import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import type { EngagementEvidenceGrant, EngagementEvidenceShare, Prisma } from "@prisma/client";
import type { Request, Response } from "express";
import prisma from "../lib/prisma";
import { approvalPermissions, krSharingVersion } from "../markets/kr/consultation";
import CaseAccess from "../utils/case-access";
import { scopeWhere, type WorkspaceScope } from "../utils/workspace";
import { contentDisposition } from "../utils/content-disposition";
import HttpError from "../utils/http-error";
import { clientEvidenceWithdrawalEnabled, studioOutlookEnabled, supportsExplicitEvidence } from "../utils/engagement-evidence-policy";
import { extractPages } from "../utils/document-text-extraction";
import { isEncryptedField, openField, sealField } from "../utils/field-crypto";
import logger from "../utils/logger";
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
const EXCERPT_FIELD = "EngagementEvidenceGrant.extractedText";
const MAX_SHARED_INPUT_BYTES = 5 * 1024 * 1024;
const MAX_SHARED_TEXT = 12_000;
const MAX_PROCESSING_ATTEMPTS = 3;
const PROCESSING_LEASE_MS = 10 * 60_000;
const attachmentWithDocument = {
  message: { select: { claimId: true, documentId: true, author: { select: { id: true, name: true, username: true } } } },
  sourceFile: { select: { id: true, s3Key: true, deletedAt: true, fileStatus: true } },
  grant: { select: { withdrawnAt: true, processingState: true } },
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

async function grantScope(grant: EngagementEvidenceGrant, db: Prisma.TransactionClient = prisma) {
  if (grant.withdrawnAt) return null;
  if (grant.organizationId && !await db.organizationMember.findFirst({
    where: { organizationId: grant.organizationId, userId: grant.recipientId, status: "ACCEPTED" },
    select: { userId: true },
  })) return null;
  const actor: EvidenceActor = { side: "LAWYER", userId: grant.recipientId, tenantCode: grant.tenantCode, organizationId: grant.organizationId };
  const scope = await activeEngagement(actor, grant.requestId, grant.claimId, db);
  if (!scope || scope.claim.lawyerCaseId !== grant.matterId || scope.clientId !== grant.senderId) return null;
  const receipts = await db.engagementEvidenceShare.findMany({
    where: {
      grantId: grant.id, requestId: scope.id, consentVersion: scope.consentVersion,
      message: { claimId: scope.claim.id, document: { caseId: scope.caseId, organizationId: scope.sourceOrganization, status: "ACTIVE" } },
      sourceFile: { deletedAt: null, fileStatus: "ACTIVE" },
    },
    take: 1, orderBy: { id: "asc" },
  });
  return receipts[0] && belongsTo(receipts[0], scope) ? { scope, receipt: receipts[0] } : null;
}

async function resolveShare(engagement: Engagement, shareId: string) {
  const share = await prisma.engagementEvidenceShare.findFirst({
    where: { id: shareId, requestId: engagement.id, message: { claimId: engagement.claim.id } },
    include: attachmentWithDocument,
  });
  if (!share || !belongsTo(share, engagement)) return null;
  if (share.grant?.withdrawnAt) return { share, doc: null, revision: null };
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
  if (share.grantId) {
    const grant = await prisma.engagementEvidenceGrant.findUniqueOrThrow({
      where: { id: share.grantId }, select: { withdrawnAt: true, processingState: true },
    });
    if (grant.withdrawnAt) return { share: { ...share, grant }, doc: null, revision: null };
    share.grant = grant;
  }
  const revision = data?.versionId === versionId && data.length !== undefined ? { key, versionId, sizeBytes: data.length } : null;
  return { share, doc, revision };
}

const unavailable = (share: EngagementEvidenceShare) => ({
  shareId: share.id, messageId: share.messageId, revisionId: share.revisionId,
  filename: null, contentType: null, sizeBytes: null, evidenceDate: null,
  sharedAt: share.createdAt.toISOString(), sharedBy: null, availability: "unavailable" as const, actions: [] as string[],
});

async function attachment(engagement: Engagement, shareId: string, actor?: EvidenceActor) {
  const result = await resolveShare(engagement, shareId);
  if (!result) return null;
  const { share, doc, revision } = result;
  const grantFields = actor?.side === "CLIENT" && share.grantId
    ? { grantId: share.grantId, canWithdraw: !share.grant?.withdrawnAt && clientEvidenceWithdrawalEnabled(actor.tenantCode) }
    : {};
  if (!doc || !revision) return { ...unavailable(share), ...grantFields };
  const author = share.message.author;
  const contentType = share.contentType;
  return {
    ...unavailable(share), ...grantFields, filename: share.filename, contentType, evidenceDate: share.evidenceDate,
    sizeBytes: revision.sizeBytes, sharedBy: author ? { id: author.id, name: author.name ?? author.username } : null,
    availability: "available" as const, actions: safeInline(contentType) ? ["open", "download"] : ["download"],
    ...(!actor && share.grant ? { processingState: share.grant.processingState } : {}),
  };
}

export default class EngagementEvidenceSvc {
  static async allowsGrant(grant: EngagementEvidenceGrant, userId: string) {
    if (grant.recipientId !== userId) return false;
    const live = await grantScope(grant);
    if (!live) return false;
    const resolved = await resolveShare(live.scope, live.receipt.id);
    return !!resolved?.revision;
  }

  static async outlookSources(matterId: string, actor: EvidenceActor) {
    if (!studioOutlookEnabled(actor.tenantCode)) return [];
    const grants = await prisma.engagementEvidenceGrant.findMany({
      where: { matterId, recipientId: actor.userId, organizationId: actor.organizationId, tenantCode: actor.tenantCode,
        withdrawnAt: null, processingState: "READY" },
      orderBy: { id: "asc" }, take: 3,
    });
    const sources = [];
    for (const grant of grants) {
      if (!await EngagementEvidenceSvc.allowsGrant(grant, actor.userId)) continue;
      const live = await grantScope(grant);
      const text = openField(grant.extractedText, EXCERPT_FIELD);
      if (live && text) sources.push({ id: grant.id, name: live.receipt.filename, text });
    }
    return sources;
  }

  static async fenceOutlook(tx: Prisma.TransactionClient, matterId: string, actor: EvidenceActor, ids: string[]) {
    if (!studioOutlookEnabled(actor.tenantCode)) throw notFound();
    for (const id of [...ids].sort()) {
      const grant = await tx.engagementEvidenceGrant.findUnique({ where: { id } });
      if (!grant) throw notFound();
      await tx.$queryRaw`SELECT id FROM "ClientRequest" WHERE id = ${grant.requestId} FOR UPDATE`;
      const current = await tx.engagementEvidenceGrant.findUniqueOrThrow({ where: { id } });
      if (current.matterId !== matterId || current.recipientId !== actor.userId || current.organizationId !== actor.organizationId ||
        current.tenantCode !== actor.tenantCode || current.processingState !== "READY" || !await grantScope(current, tx)) throw notFound();
    }
  }

  static async assertOutlookVersionsAvailable(ids: string[], actor: EvidenceActor) {
    const grants = await prisma.engagementEvidenceGrant.findMany({ where: { id: { in: ids } } });
    if (grants.length !== ids.length) throw notFound();
    for (const grant of grants) {
      if (!await EngagementEvidenceSvc.allowsGrant(grant, actor.userId)) throw notFound();
    }
  }

  static async processNext() {
    const tenants = ["KR", "UK"].filter(studioOutlookEnabled);
    if (!tenants.length) return;
    const now = new Date();
    const available = {
      tenantCode: { in: tenants }, withdrawnAt: null, nextAttemptAt: { lte: now },
      OR: [
        { processingState: "PENDING" as const, attempts: { lt: MAX_PROCESSING_ATTEMPTS } },
        { processingState: "PROCESSING" as const, leaseUntil: { lt: now } },
      ],
    };
    const pending = await prisma.engagementEvidenceGrant.findFirst({ where: available, orderBy: { nextAttemptAt: "asc" } });
    if (!pending) return;
    const leaseUntil = new Date(now.getTime() + PROCESSING_LEASE_MS);
    const claimed = await prisma.engagementEvidenceGrant.updateMany({
      where: { id: pending.id, ...available, attempts: pending.attempts },
      data: { processingState: "PROCESSING", attempts: { increment: 1 }, leaseUntil },
    });
    if (!claimed.count) return;
    const owned = { id: pending.id, withdrawnAt: null, leaseUntil, processingState: "PROCESSING" as const };
    try {
      const live = await grantScope(pending);
      const source = live && await resolveShare(live.scope, live.receipt.id);
      if (!source?.revision || source.revision.sizeBytes > MAX_SHARED_INPUT_BYTES || pending.attempts >= MAX_PROCESSING_ATTEMPTS) {
        await prisma.engagementEvidenceGrant.updateMany({ where: owned, data: { processingState: "FAILED", leaseUntil: null } });
        return;
      }
      const stream = await getOriginalStream(source.revision.key, undefined, source.revision.versionId);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of stream.body) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > MAX_SHARED_INPUT_BYTES) throw new Error("Shared evidence exceeded the processing limit");
        chunks.push(bytes);
      }
      if (size !== source.revision.sizeBytes || !await EngagementEvidenceSvc.allowsGrant(pending, pending.recipientId)) throw notFound();
      const { pages } = await extractPages(Buffer.concat(chunks), source.share.contentType, source.share.filename);
      const text = pages.map(page => page.text).join("\n").trim().slice(0, MAX_SHARED_TEXT);
      if (!text) throw new Error("No readable text in the shared evidence");
      const sealed = sealField(text, EXCERPT_FIELD, true);
      if (!isEncryptedField(sealed)) throw new Error("Shared evidence requires encrypted extraction storage");
      await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "ClientRequest" WHERE id = ${pending.requestId} FOR UPDATE`;
        const current = await tx.engagementEvidenceGrant.findUniqueOrThrow({ where: { id: pending.id } });
        if (!studioOutlookEnabled(pending.tenantCode) || !await grantScope(current, tx)) throw notFound();
        await tx.engagementEvidenceGrant.updateMany({
          where: owned, data: { processingState: "READY", leaseUntil: null, extractedText: sealed },
        });
      });
    } catch (error) {
      logger.warn("Shared evidence processing failed", { grantId: pending.id, kind: error instanceof Error ? error.name : "unknown" });
      await prisma.engagementEvidenceGrant.updateMany({
        where: owned,
        data: {
          processingState: pending.attempts + 1 >= MAX_PROCESSING_ATTEMPTS ? "FAILED" : "PENDING",
          leaseUntil: null, nextAttemptAt: new Date(Date.now() + 30_000 * (pending.attempts + 1)),
        },
      });
    }
  }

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
    if (actor.side !== "CLIENT") throw notFound();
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
      const grant = await tx.engagementEvidenceGrant.upsert({
        where: { activeKey: digest([claimId, engagement.claim.lawyerCaseId, revision.id, engagement.consentVersion]) },
        update: {},
        create: {
          activeKey: digest([claimId, engagement.claim.lawyerCaseId, revision.id, engagement.consentVersion]),
          tenantCode: actor.tenantCode, requestId, claimId, matterId: engagement.claim.lawyerCaseId!,
          senderId: actor.userId, recipientId: engagement.claim.lawyerId, organizationId: engagement.claim.organizationId,
          revisionId: revision.id, storageVersionId: revision.versionId,
        },
      });
      const message = await tx.engagementMessage.create({
        data: { requestId, claimId, authorId: actor.userId, side: "CLIENT", body: input.sealedBody, documentId: doc.id },
      });
      const share = await tx.engagementEvidenceShare.create({
        data: {
          messageId: message.id, requestId, senderId: actor.userId, recipientId: engagement.claim.lawyerId,
          consentVersion: engagement.consentVersion, revisionId: revision.id, sourceFileId: revision.fileId,
          storageVersionId: revision.versionId, filename: doc.name, contentType: doc.mimeType ?? "application/octet-stream",
          evidenceDate, idempotencyKey: input.key, inputDigest,
          grantId: grant.id,
          createdAt: message.createdAt,
        },
      });
      await tx.clientRequestClaim.update({ where: { id: claimId }, data: { clientReadAt: message.createdAt } });
      return { share, created: true };
    });
  }

  static async attachment(engagement: Engagement | null, shareId: string, actor?: EvidenceActor) {
    if (!engagement) return null;
    return attachment(engagement, shareId, actor).catch(error => {
      if (error instanceof HttpError && error.statusCode === 503) return null;
      throw error;
    });
  }

  static async withdraw(actor: EvidenceActor, requestId: string, shareId: string, expectedGrantId: string) {
    if (actor.side !== "CLIENT" || !clientEvidenceWithdrawalEnabled(actor.tenantCode)) throw notFound();
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "ClientRequest" WHERE id = ${requestId} AND "clientId" = ${actor.userId} FOR UPDATE`;
      const engagement = await activeEngagement(actor, requestId, undefined, tx);
      if (!engagement) throw notFound();
      const share = await tx.engagementEvidenceShare.findFirst({
        where: { id: shareId, requestId, message: { claimId: engagement.claim.id } },
      });
      if (!share?.grantId || !belongsTo(share, engagement)) throw notFound();
      if (share.grantId !== expectedGrantId) throw new HttpError("Evidence grant changed", 409, "EVIDENCE_GRANT_CONFLICT");
      await tx.engagementEvidenceGrant.updateMany({
        where: { id: expectedGrantId, withdrawnAt: null },
        data: { withdrawnAt: new Date(), activeKey: null, extractedText: null, leaseUntil: null },
      });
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
    const rows = await Promise.all(page.map(share => attachment(engagement, share.id, actor)));
    return { items: rows.filter(row => row !== null), nextCursor: shares.length > limit ? page.at(-1)?.id : null };
  }

  /** The client's files shared into the lawyer's matter, for Studio. `engaged: false` with no
   * items when the lawyer can open the matter but no client is engaged on it, so Studio stops
   * polling; 404 when they can't open it, or the engagement doesn't check out
   * (FORHU/ilovelawyer-app#1211). */
  static async listForMatter(actor: EvidenceActor & WorkspaceScope, matterId: string, limit: number, cursor?: string) {
    if (actor.side !== "LAWYER") throw notFound();
    const claims = await prisma.clientRequestClaim.findMany({
      where: {
        lawyerCaseId: matterId, lawyerId: actor.userId, organizationId: actor.organizationId,
        outcome: "ENGAGED", request: { status: "ENGAGED" },
      },
      select: { id: true, requestId: true },
      take: 2,
    });
    if (claims.length === 0) {
      // A matter with any client claim on it (a closed or not-yet-engaged one included) keeps its
      // 404, so the existing withdrawal and close rules stand.
      const [matter, linked] = await Promise.all([
        prisma.case.findFirst({
          where: { id: matterId, status: "ACTIVE", ...scopeWhere(actor), ...CaseAccess.visibleWhere(actor.userId) },
          select: { id: true },
        }),
        prisma.clientRequestClaim.count({ where: { lawyerCaseId: matterId } }),
      ]);
      if (!matter || linked > 0) throw notFound();
      return { items: [], nextCursor: null, engaged: false };
    }
    if (claims.length !== 1) throw notFound();
    const claim = claims[0];
    const engagement = await activeEngagement(actor, claim.requestId, claim.id);
    if (!engagement || engagement.claim.lawyerCaseId !== matterId) throw notFound();

    // Send deduplicates retries by key. Studio also collapses separate sends of the same revision.
    const revisions = await prisma.engagementEvidenceShare.groupBy({
      by: ["revisionId"],
      where: {
        requestId: engagement.id, senderId: engagement.clientId, recipientId: actor.userId,
        consentVersion: engagement.consentVersion, message: { claimId: claim.id }, grant: { withdrawnAt: null },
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
      engaged: true,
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
    const assertCurrentAccess = async () => {
      const current = await activeEngagement(actor, engagement.id, engagement.claim.id);
      if (!current || !belongsTo(result.share, current)) throw notFound();
      if (result.share.grantId) {
        const grant = await prisma.engagementEvidenceGrant.findUnique({ where: { id: result.share.grantId } });
        if (!grant || !await grantScope(grant)) throw notFound();
      }
    };
    if (req.method === "HEAD" && !range) {
      await assertCurrentAccess();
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
    try {
      await assertCurrentAccess();
    } catch (error) {
      stream.body.destroy();
      throw error;
    }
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

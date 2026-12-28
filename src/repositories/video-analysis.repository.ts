import { Prisma, VideoAnalysisStatus } from "@prisma/client";
import prisma from "../lib/prisma";
import { filedPartyWhere } from "../constants/case-party.constants";
import { VIDEO_USAGE_FEATURE } from "../constants/video-analysis.constants";
import { getAdminTenant } from "../context/admin-tenant";

const DOCUMENT_SELECT = {
  id: true,
  name: true,
  userId: true,
  organizationId: true,
  caseId: true,
  consultationId: true,
  mimeType: true,
  fileSize: true,
  ragStatus: true,
  file: { select: { s3Key: true } },
  organization: { select: { tenantId: true, videoMonthlyCapUsd: true, tenant: { select: { code: true } } } },
  user: { select: { tenantId: true, tenant: { select: { code: true } } } },
} as const;

export type VideoDocument = NonNullable<Awaited<ReturnType<typeof VideoAnalysisRepo.findDocument>>>;

export default class VideoAnalysisRepo {
  /** Creates the document's job if it has none. A DONE job keeps its analysis and puts it back
   * without paying for it again (VideoAnalysisSvc.run). */
  /** `timedTranscript`, when given, replaces the job's (a new transcript was just made). */
  static async upsertForDocument(documentId: string, timedTranscript?: string | null) {
    const data = timedTranscript !== undefined ? { timedTranscript } : {};
    return prisma.videoAnalysisJob.upsert({ where: { documentId }, create: { documentId, ...data }, update: data });
  }

  /** The document's chunks were just replaced by a fresh transcript, so none of them is analysis
   * any more. Called by extraction inside the same transaction that replaces the chunks, holding
   * the job row's lock, so a segment being indexed at that moment (which takes the same lock) can
   * never splice at a stale position. */
  static async resetPrefix(documentId: string, tx: Prisma.TransactionClient) {
    await tx.$queryRaw`SELECT id FROM "VideoAnalysisJob" WHERE "documentId" = ${documentId} FOR UPDATE`;
    await tx.videoAnalysisJob.updateMany({ where: { documentId }, data: { prefixChunkCount: 0 } });
  }

  /** One user's jobs held for `holdReason` (consent). */
  static async findHeldForUser(userId: string, holdReason: string) {
    return prisma.videoAnalysisJob.findMany({
      where: { status: VideoAnalysisStatus.PENDING, holdReason, document: { userId } },
      select: { id: true, documentId: true },
    });
  }

  static async findByDocument(documentId: string) {
    return prisma.videoAnalysisJob.findUnique({ where: { documentId } });
  }

  static async findDocument(documentId: string) {
    return prisma.document.findUnique({ where: { id: documentId }, select: DOCUMENT_SELECT });
  }

  /** Takes the job's lease for `owner` (one run) until `until`, if no live lease is held, by
   * anyone, this process included. */
  static async acquireLease(jobId: string, owner: string, until: Date, now = new Date()): Promise<boolean> {
    const { count } = await prisma.videoAnalysisJob.updateMany({
      where: { id: jobId, OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] },
      data: { lockedBy: owner, lockedUntil: until },
    });
    return count === 1;
  }

  static async renewLease(jobId: string, owner: string, until: Date) {
    await prisma.videoAnalysisJob.updateMany({ where: { id: jobId, lockedBy: owner }, data: { lockedUntil: until } });
  }

  static async releaseLease(jobId: string, owner: string) {
    await prisma.videoAnalysisJob.updateMany({ where: { id: jobId, lockedBy: owner }, data: { lockedBy: null, lockedUntil: null } });
  }

  static async update(jobId: string, data: Prisma.VideoAnalysisJobUpdateInput) {
    return prisma.videoAnalysisJob.update({ where: { id: jobId }, data });
  }

  /** Adds one call's tokens and cost to the job's running totals (and the segment's). */
  static async addTotals(jobId: string, totals: { tokensIn: number; tokensOut: number; costUsd: number }, segmentId?: string) {
    const data = { tokensIn: { increment: totals.tokensIn }, tokensOut: { increment: totals.tokensOut }, costUsd: { increment: totals.costUsd } };
    await prisma.videoAnalysisJob.update({ where: { id: jobId }, data });
    if (segmentId) await prisma.videoAnalysisSegment.update({ where: { id: segmentId }, data });
  }

  static async listSegments(jobId: string) {
    return prisma.videoAnalysisSegment.findMany({ where: { jobId }, orderBy: { segmentIndex: "asc" } });
  }

  static async createSegments(jobId: string, segments: { segmentIndex: number; startSec: number; endSec: number; s3Key: string }[]) {
    await prisma.$transaction([
      prisma.videoAnalysisSegment.deleteMany({ where: { jobId } }),
      prisma.videoAnalysisSegment.createMany({ data: segments.map((s) => ({ ...s, jobId })) }),
      prisma.videoAnalysisJob.update({ where: { id: jobId }, data: { segmentCount: segments.length, segmentsDone: 0 } }),
    ]);
  }

  /** A re-drive: every part not cut yet gets a fresh round of tries at the ffmpeg function. */
  static async resetFailedCuts(jobId: string) {
    await prisma.videoAnalysisSegment.updateMany({
      where: { jobId, cutReady: false, timeline: null },
      data: { cutAttempts: 0 },
    });
  }

  static async updateSegment(segmentId: string, data: Prisma.VideoAnalysisSegmentUpdateInput) {
    return prisma.videoAnalysisSegment.update({ where: { id: segmentId }, data });
  }

  /** Saves a finished segment's timeline and counts it done. */
  static async finishSegment(
    jobId: string,
    segmentId: string,
    timeline: string,
    made: { provider?: string | null; hasSoundNotes?: boolean | null; soundNotes?: string | null } = {},
  ) {
    const [, job] = await prisma.$transaction([
      prisma.videoAnalysisSegment.update({
        where: { id: segmentId },
        data: { timeline, finishedAt: new Date(), provider: made.provider ?? null, hasSoundNotes: made.hasSoundNotes ?? null, soundNotes: made.soundNotes ?? null },
      }),
      prisma.videoAnalysisJob.update({ where: { id: jobId }, data: { segmentsDone: { increment: 1 } } }),
    ]);
    return job;
  }

  /** The case header a final analysis is given, so it knows which issues matter. */
  static async findCaseForContext(caseId: string) {
    return prisma.case.findUnique({
      where: { id: caseId },
      select: {
        caseName: true, caseAreas: true, actionType: true, jurisdiction: true, ukJurisdiction: true,
        parties: { where: filedPartyWhere, select: { name: true, designation: true, descriptor: true } },
      },
    });
  }

  /** What an organization's video analysis has been charged since `since`, from the ledger. */
  static async orgVideoSpendSince(organizationId: string, since: Date): Promise<number> {
    const { _sum } = await prisma.llmUsage.aggregate({
      where: { organizationId, feature: VIDEO_USAGE_FEATURE, chargedToUser: true, createdAt: { gte: since } },
      _sum: { estimatedCostUsd: true },
    });
    return _sum.estimatedCostUsd ?? 0;
  }

  /** What one user's video analysis has been charged since `since`, from the ledger. */
  static async userVideoSpendSince(userId: string, since: Date): Promise<number> {
    const { _sum } = await prisma.llmUsage.aggregate({
      where: { userId, feature: VIDEO_USAGE_FEATURE, chargedToUser: true, createdAt: { gte: since } },
      _sum: { estimatedCostUsd: true },
    });
    return _sum.estimatedCostUsd ?? 0;
  }

  /** What a tenant's video analysis has been charged since `since`, from the ledger (video usage
   * rows carry the tenant: VideoUsageOwner.tenantId). */
  static async tenantVideoSpendSince(tenantId: string, since: Date): Promise<number> {
    const { _sum } = await prisma.llmUsage.aggregate({
      where: { tenantId, feature: VIDEO_USAGE_FEATURE, chargedToUser: true, createdAt: { gte: since } },
      _sum: { estimatedCostUsd: true },
    });
    return _sum.estimatedCostUsd ?? 0;
  }

  /** What the videos running now (other than `excludeJobId`) are still expected to cost, by the
   * part of each one's estimate not yet done: for one user, one tenant and one organization. The
   * ledger has only what finished, so without this, videos starting together would each see the
   * same spend and could run past a monthly limit together. */
  static async inFlightVideoUsd(scope: { userId: string | null; tenantId: string | null; organizationId: string | null }, excludeJobId: string, now = new Date()) {
    const running = await prisma.videoAnalysisJob.findMany({
      where: { status: VideoAnalysisStatus.RUNNING, id: { not: excludeJobId }, lockedUntil: { gt: now } },
      select: {
        estimatedCostUsd: true, segmentsDone: true, segmentCount: true,
        document: { select: { userId: true, organizationId: true, organization: { select: { tenantId: true } }, user: { select: { tenantId: true } } } },
      },
    });
    const sums = { user: 0, tenant: 0, organization: 0 };
    for (const job of running) {
      const estimate = job.estimatedCostUsd ?? 0;
      const left = job.segmentCount ? estimate * Math.max(0, 1 - job.segmentsDone / job.segmentCount) : estimate;
      const doc = job.document;
      if (!doc) continue;
      if (scope.userId && doc.userId === scope.userId) sums.user += left;
      if (scope.tenantId && (doc.organization?.tenantId ?? doc.user?.tenantId) === scope.tenantId) sums.tenant += left;
      if (scope.organizationId && doc.organizationId === scope.organizationId) sums.organization += left;
    }
    return sums;
  }

  /** Decides whether a job may start (`check` gives its hold reason, or null) and marks it RUNNING
   * in one transaction, holding a lock per key (its user, its tenant, its organization), so two
   * videos of the same user or tenant can't both pass the monthly limits on the same spend: the
   * second waits, and then counts the first as running (inFlightVideoUsd). */
  static async startIfAllowed(
    jobId: string,
    lockKeys: string[],
    check: () => Promise<string | null>,
  ): Promise<{ hold: string; job: null } | { hold: null; job: Prisma.VideoAnalysisJobGetPayload<object> }> {
    return prisma.$transaction(async (tx) => {
      for (const key of [...new Set(lockKeys)].sort()) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
      const hold = await check();
      if (hold) return { hold, job: null } as const;
      const job = await tx.videoAnalysisJob.update({ where: { id: jobId }, data: { status: VideoAnalysisStatus.RUNNING, holdReason: null, nextAttemptAt: null } });
      return { hold: null, job } as const;
    }, { timeout: 60_000 });
  }

  /** Jobs held by a monthly limit since before `before` (the start of this month). */
  static async findMonthlyHeldBefore(holdReasons: string[], before: Date) {
    return prisma.videoAnalysisJob.findMany({
      where: { status: VideoAnalysisStatus.PENDING, holdReason: { in: holdReasons }, updatedAt: { lt: before } },
      select: { id: true, documentId: true },
      take: 500,
    });
  }

  /** Jobs held for `holdReason` in a tenant (the organization's tenant, else the owner's). */
  static async findHeld(tenantId: string, holdReason: string) {
    return prisma.videoAnalysisJob.findMany({
      where: {
        status: VideoAnalysisStatus.PENDING,
        holdReason,
        document: { OR: [{ organization: { tenantId } }, { organizationId: null, user: { tenantId } }] },
      },
      select: { id: true, documentId: true },
    });
  }

  static async clearHold(jobIds: string[]) {
    if (!jobIds.length) return;
    await prisma.videoAnalysisJob.updateMany({ where: { id: { in: jobIds } }, data: { holdReason: null } });
  }

  /** Jobs whose message may have been lost: queued with no hold, a RUNNING job whose lease ran out,
   * or a RETRY_WAIT past its time — all untouched for `staleMs`. Re-sending is safe: the lease
   * keeps a duplicate from running twice. */
  static async findStale(staleMs: number, now = new Date()) {
    const before = new Date(now.getTime() - staleMs);
    return prisma.videoAnalysisJob.findMany({
      where: {
        updatedAt: { lt: before },
        OR: [
          { status: VideoAnalysisStatus.PENDING, holdReason: null },
          { status: VideoAnalysisStatus.RUNNING, OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] },
          { status: VideoAnalysisStatus.RETRY_WAIT, nextAttemptAt: { lt: before } },
        ],
      },
      select: { documentId: true },
      take: 100,
    });
  }

  /** The admin page's list: newest first. */
  static async listForAdmin(take: number, skip: number, status?: VideoAnalysisStatus) {
    const tenant = getAdminTenant();
    const where: Prisma.VideoAnalysisJobWhereInput = {
      ...(status ? { status } : {}),
      ...(tenant ? { document: { OR: [{ organization: { tenantId: tenant.id } }, { organizationId: null, user: { tenantId: tenant.id } }] } } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.videoAnalysisJob.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take,
        skip,
        select: {
          id: true, documentId: true, status: true, holdReason: true, attempts: true, nextAttemptAt: true, lastError: true,
          model: true, durationSec: true, estimatedCostUsd: true, segmentCount: true, segmentsDone: true,
          tokensIn: true, tokensOut: true, costUsd: true, finishedAt: true, createdAt: true, updatedAt: true,
          document: { select: { name: true, caseId: true, organization: { select: { name: true, tenant: { select: { code: true } } } }, user: { select: { email: true, tenant: { select: { code: true } } } } } },
        },
      }),
      prisma.videoAnalysisJob.count({ where }),
    ]);
    return { rows, total };
  }

  /** The ids among `ids` the current admin's tenant can see. */
  static async listForAdminIds(ids: string[]) {
    const tenant = getAdminTenant();
    const rows = await prisma.videoAnalysisJob.findMany({
      where: { id: { in: ids }, ...(tenant ? { document: { OR: [{ organization: { tenantId: tenant.id } }, { organizationId: null, user: { tenantId: tenant.id } }] } } : {}) },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  static async findById(id: string) {
    return prisma.videoAnalysisJob.findUnique({ where: { id } });
  }

  /** Document ids with segment copies under video-segments/ that still exist. */
  static async existingDocumentIds(ids: string[]): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const rows = await prisma.document.findMany({ where: { id: { in: ids } }, select: { id: true } });
    return new Set(rows.map((r) => r.id));
  }
}

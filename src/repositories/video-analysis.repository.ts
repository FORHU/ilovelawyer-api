import { Prisma, VideoAnalysisStatus, type VideoAnalysisJob } from "@prisma/client";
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
  user: { select: { tenantId: true, role: true, tenant: { select: { code: true } } } },
} as const;

/** What is left to spend of a job's estimate: a resumed job has already been charged for its
 * finished parts. */
export function remainingEstimateUsd(job: { estimatedCostUsd: number | null; segmentCount: number; segmentsDone: number }): number {
  const estimate = job.estimatedCostUsd ?? 0;
  return job.segmentCount ? estimate * Math.max(0, 1 - job.segmentsDone / job.segmentCount) : estimate;
}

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

  /** How many videos sent with this chat message still have their picture analysis queued or
   * under way. A job held (holdReason: consent, a monthly limit, a video that can't be analyzed)
   * isn't counted: nothing will finish it while a chat turn waits. */
  static async countAnalysingByMessage(messageId: string): Promise<number> {
    return prisma.videoAnalysisJob.count({
      where: {
        document: { messageId },
        OR: [
          { status: VideoAnalysisStatus.RUNNING },
          { status: VideoAnalysisStatus.RETRY_WAIT },
          { status: VideoAnalysisStatus.PENDING, holdReason: null },
        ],
      },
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

  /** A segment's MediaConvert cut: its job, tries and whether it finished. */
  /** A re-drive: every part not cut yet gets a fresh round of MediaConvert tries. */
  static async resetFailedCuts(jobId: string) {
    await prisma.videoAnalysisSegment.updateMany({
      where: { jobId, cutReady: false, timeline: null },
      data: { cutJobId: null, cutAttempts: 0, cutRound: { increment: 1 } },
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

  /** Checks a job's budget and marks it RUNNING in one step, under advisory locks on its user's
   * and its tenant's video budget, so videos that start together can't all pass a monthly limit
   * that only one of them fits under. `decide` gets what other RUNNING jobs (with a live lease)
   * of the same user and tenant still expect to spend, and answers a hold reason or null. A held
   * job goes back to PENDING with that reason. */
  static async claimRun(
    jobId: string,
    owners: { userId: string | null; tenantId: string | null },
    decide: (running: { user: number; tenant: number }) => Promise<string | null>,
  ): Promise<{ job: VideoAnalysisJob; holdReason: string | null }> {
    return prisma.$transaction(
      async (tx) => {
        const keys = [owners.userId && `video-budget:user:${owners.userId}`, owners.tenantId && `video-budget:tenant:${owners.tenantId}`]
          .filter((k): k is string => !!k)
          .sort();
        for (const key of keys) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
        const now = new Date();
        const running = async (document: Prisma.DocumentWhereInput) => {
          const rows = await tx.videoAnalysisJob.findMany({
            where: { id: { not: jobId }, status: VideoAnalysisStatus.RUNNING, lockedUntil: { gt: now }, document },
            select: { estimatedCostUsd: true, segmentCount: true, segmentsDone: true },
          });
          return rows.reduce((sum, r) => sum + remainingEstimateUsd(r), 0);
        };
        const user = owners.userId ? await running({ userId: owners.userId }) : 0;
        const tenant = owners.tenantId
          ? await running({ OR: [{ organization: { is: { tenantId: owners.tenantId } } }, { organizationId: null, user: { is: { tenantId: owners.tenantId } } }] })
          : 0;
        const holdReason = await decide({ user, tenant });
        const job = await tx.videoAnalysisJob.update({
          where: { id: jobId },
          data: holdReason
            ? { status: VideoAnalysisStatus.PENDING, holdReason }
            : { status: VideoAnalysisStatus.RUNNING, holdReason: null, nextAttemptAt: null },
        });
        return { job, holdReason };
      },
      { timeout: 30_000 },
    );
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

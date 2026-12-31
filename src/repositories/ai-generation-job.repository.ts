import prisma from "../lib/prisma";
import { AiGenerationKind } from "../constants";
import { Prisma } from "@prisma/client";
import { RefreshOutcome, RefreshProgress } from "../types/case-refresh";
import { refreshCorpus } from "../utils/case-refresh-progress";

export default class AiGenerationJobRepo {
  static async findBySubjectAndKind(subjectId: string, kind: AiGenerationKind) {
    return prisma.aiGenerationJob.findUnique({ where: { subjectId_kind: { subjectId, kind } } });
  }

  /** The subject's jobs of these kinds, whatever their status. */
  static async listBySubjectAndKinds(subjectId: string, kinds: readonly AiGenerationKind[]) {
    return prisma.aiGenerationJob.findMany({ where: { subjectId, kind: { in: [...kinds] } } });
  }

  /** The subject's jobs of these kinds that are IN_PROGRESS (staleness is the caller's to judge). */
  static async listInProgress(subjectId: string, kinds: readonly AiGenerationKind[]) {
    return prisma.aiGenerationJob.findMany({ where: { subjectId, kind: { in: [...kinds] }, status: "IN_PROGRESS" } });
  }

  static async create(subjectId: string, kind: AiGenerationKind) {
    return prisma.aiGenerationJob.create({ data: { subjectId, kind } });
  }

  /** Reclaims a finished/stale row for a fresh run — see AiGenerationLockSvc.begin. */
  static async markInProgress(subjectId: string, kind: AiGenerationKind, expected: {
    startedAt: Date; status: string; heartbeatAt: Date | null;
  }) {
    return prisma.aiGenerationJob.update({
      where: {
        subjectId_kind: { subjectId, kind }, startedAt: expected.startedAt,
        status: expected.status as Prisma.EnumAiGenerationStatusFilter["equals"], heartbeatAt: expected.heartbeatAt,
      },
      data: {
        status: "IN_PROGRESS", startedAt: new Date(Math.max(Date.now(), expected.startedAt.getTime() + 1)),
        finishedAt: null, error: null, stage: null, heartbeatAt: null, refreshOutcome: Prisma.DbNull, refreshWorkerId: null,
      },
    });
  }

  static async updateStatus(subjectId: string, kind: AiGenerationKind, status: "DONE" | "FAILED", error?: string, owner?: string | Date,
    interrupted?: { startedAt: Date; heartbeatAt?: Date | null }) {
    const startedAt = owner instanceof Date ? owner : undefined;
    const workerId = typeof owner === "string" ? owner : undefined;
    return prisma.aiGenerationJob.update({
      where: {
        subjectId_kind: { subjectId, kind },
        ...(startedAt ? { status: "IN_PROGRESS", startedAt } : {}),
        ...(workerId ? { status: "IN_PROGRESS", refreshWorkerId: workerId } : {}),
        ...(interrupted ? { status: "IN_PROGRESS", startedAt: interrupted.startedAt, heartbeatAt: interrupted.heartbeatAt ?? null } : {}),
      },
      data: { status, finishedAt: new Date(), error: error ?? null },
    }).catch((err: unknown) => {
      if (startedAt && err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") return null;
      throw err;
    });
  }

  static async claimRefresh(subjectId: string, workerId: string, row: { startedAt: Date; heartbeatAt: Date | null }) {
    const result = await prisma.aiGenerationJob.updateMany({
      where: { subjectId, kind: "caseRefresh", status: "IN_PROGRESS", ...row },
      data: { refreshWorkerId: workerId, heartbeatAt: new Date() },
    });
    return result.count > 0;
  }

  static async saveRefreshProgress(subjectId: string, workerId: string, progress: RefreshProgress) {
    const result = await prisma.aiGenerationJob.updateMany({
      where: { subjectId, kind: "caseRefresh", status: "IN_PROGRESS", refreshWorkerId: workerId },
      data: { refreshProgress: progress as unknown as Prisma.InputJsonValue },
    });
    return result.count > 0;
  }

  static async completeRefresh(
    caseId: string, workerId: string, outcome: RefreshOutcome, corpus: ReturnType<typeof refreshCorpus>,
    progress: RefreshProgress, stampSuccess: boolean,
  ) {
    return prisma.$transaction(async (tx) => {
      const updated = await tx.aiGenerationJob.updateMany({
        where: { subjectId: caseId, kind: "caseRefresh", status: "IN_PROGRESS", refreshWorkerId: workerId },
        data: { refreshOutcome: outcome as unknown as Prisma.InputJsonValue },
      });
      if (!updated.count) return false;
      const subject = await tx.case.findUnique({ where: { id: caseId }, select: { organizationId: true } });
      if (!subject) return false;
      const docs = await tx.document.findMany({
        where: { caseId, ...(subject.organizationId ? { organizationId: subject.organizationId } : {}) },
        select: { id: true, ragStatus: true, extractionRevision: true, status: true },
      });
      const current = refreshCorpus(docs);
      if (current.key !== corpus.key || current.mapKey !== corpus.mapKey) return false;
      await tx.aiGenerationJob.updateMany({
        where: { subjectId: caseId, kind: "caseRefresh" },
        data: {
          refreshProgress: {
            ...progress, settled: true, successfulKey: stampSuccess ? corpus.key : progress.successfulKey,
          } as unknown as Prisma.InputJsonValue,
        },
      });
      if (stampSuccess) {
        await tx.case.update({
          where: { id: caseId },
          data: { lastRefreshedAt: new Date(), readySetFingerprint: corpus.fingerprint },
        });
      }
      return true;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  /** Records an IN_PROGRESS job's stage. Filtered on IN_PROGRESS so a stage report that lands
   * after the job finished (they're fire-and-forget) can't touch the finished row; returns
   * whether it did anything. */
  static async updateStage(subjectId: string, kind: AiGenerationKind, stage: string, workerId?: string): Promise<boolean> {
    const { count } = await prisma.aiGenerationJob.updateMany({
      where: { subjectId, kind, status: "IN_PROGRESS", ...(workerId ? { refreshWorkerId: workerId } : {}) },
      data: { stage },
    });
    return count > 0;
  }

  /** Stamps a running job's heartbeat. Filtered on IN_PROGRESS, like updateStage, so a late tick
   * can't touch a finished row. */
  static async touchHeartbeat(subjectId: string, kind: AiGenerationKind, owner?: string | Date): Promise<void> {
    await prisma.aiGenerationJob.updateMany({
      where: {
        subjectId, kind, status: "IN_PROGRESS",
        startedAt: owner instanceof Date ? owner : undefined,
        refreshWorkerId: typeof owner === "string" ? owner : undefined,
      },
      data: { heartbeatAt: new Date() },
    });
  }
}

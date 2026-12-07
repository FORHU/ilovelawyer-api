import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import { AiGenerationKind } from "../constants";

export default class AiGenerationJobRepo {
  static async findBySubjectAndKind(subjectId: string, kind: AiGenerationKind) {
    return prisma.aiGenerationJob.findUnique({ where: { subjectId_kind: { subjectId, kind } } });
  }

  /** The subject's jobs of these kinds that are IN_PROGRESS (staleness is the caller's to judge). */
  static async listInProgress(subjectId: string, kinds: readonly AiGenerationKind[]) {
    return prisma.aiGenerationJob.findMany({ where: { subjectId, kind: { in: [...kinds] }, status: "IN_PROGRESS" } });
  }

  static async create(subjectId: string, kind: AiGenerationKind) {
    return prisma.aiGenerationJob.create({ data: { subjectId, kind } });
  }

  /** Reclaims a finished/stale row for a fresh run — see AiGenerationLockSvc.begin. */
  static async markInProgress(subjectId: string, kind: AiGenerationKind) {
    return prisma.aiGenerationJob.update({
      where: { subjectId_kind: { subjectId, kind } },
      data: { status: "IN_PROGRESS", startedAt: new Date(), finishedAt: null, error: null, stage: null, heartbeatAt: null },
    });
  }

  static async updateStatus(subjectId: string, kind: AiGenerationKind, status: "DONE" | "FAILED", error?: string, startedAt?: Date) {
    return prisma.aiGenerationJob.update({
      where: { subjectId_kind: { subjectId, kind }, ...(startedAt && { startedAt, status: "IN_PROGRESS" }) },
      data: { status, finishedAt: new Date(), error: error ?? null },
    }).catch((err: unknown) => {
      if (startedAt && err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") return null;
      throw err;
    });
  }

  /** Records an IN_PROGRESS job's stage. Filtered on IN_PROGRESS so a stage report that lands
   * after the job finished (they're fire-and-forget) can't touch the finished row; returns
   * whether it did anything. */
  static async updateStage(subjectId: string, kind: AiGenerationKind, stage: string): Promise<boolean> {
    const { count } = await prisma.aiGenerationJob.updateMany({
      where: { subjectId, kind, status: "IN_PROGRESS" },
      data: { stage },
    });
    return count > 0;
  }

  /** Stamps a running job's heartbeat. Filtered on IN_PROGRESS, like updateStage, so a late tick
   * can't touch a finished row. */
  static async touchHeartbeat(subjectId: string, kind: AiGenerationKind, startedAt?: Date): Promise<void> {
    await prisma.aiGenerationJob.updateMany({
      where: { subjectId, kind, status: "IN_PROGRESS", startedAt },
      data: { heartbeatAt: new Date() },
    });
  }
}

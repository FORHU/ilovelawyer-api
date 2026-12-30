import prisma from "../lib/prisma";
import type { OverviewPane } from "../types/client-overview";
import { claimDailyRun, releaseDailyRun } from "./daily-run-cap";

export type ClientOverviewPanes = Partial<Record<OverviewPane, "DONE" | "FAILED">>;

export default class ClientOverviewRepo {
  static async find(caseId: string) {
    return prisma.caseClientOverview.findUnique({ where: { caseId } });
  }

  /** Written once a run finishes with at least one pane successful — see
   * ClientOverviewSvc.generateInner. `panes` replaces the whole map: a pane this run didn't touch
   * keeps no stale entry from a previous run, since every run always attempts every pane. */
  static async saveResult(
    caseId: string,
    data: { summary: string | null; panes: ClientOverviewPanes; readySetFingerprint: string; documentIds: string[] },
  ) {
    await prisma.caseClientOverview.upsert({
      where: { caseId },
      create: { caseId, generatedAt: new Date(), ...data },
      update: { generatedAt: new Date(), ...data },
    });
  }

  /** The site of the case's workspace (UK, KR, …), or null when it has none. */
  static async tenantCodeOf(caseId: string): Promise<string | null> {
    const row = await prisma.case.findUnique({ where: { id: caseId }, select: { organization: { select: { tenant: { select: { code: true } } } } } });
    return row?.organization?.tenant.code ?? null;
  }

  /** Claims one of today's runs against the daily cap (D1), in one statement: see
   * daily-run-cap.ts. Returns null (nothing claimed, nothing written) once today's cap is already
   * used — the caller refuses the request with that. */
  static async claimDailyRun(caseId: string, today: Date, cap: number): Promise<{ leftToday: number } | null> {
    return claimDailyRun("CaseClientOverview", caseId, today, cap);
  }

  /** Gives back a run claimed today that never started (another run held the lock). */
  static async releaseDailyRun(caseId: string, today: Date): Promise<void> {
    await releaseDailyRun("CaseClientOverview", caseId, today);
  }
}

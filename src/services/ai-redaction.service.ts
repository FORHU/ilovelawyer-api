import prisma from "../lib/prisma";
import logger from "../utils/logger";
import CaseAccess from "../utils/case-access";
import type { PersonalNumberType } from "../utils/personal-number-mask";
import { tallyToCounts } from "../utils/personal-number-mask";

export type RedactionCounts = Partial<Record<PersonalNumberType, number>>;

export interface AiRedactionView {
  /** Per chat turn, keyed by the user's message id (the reply's parent). */
  messages: { messageId: string; consultationId: string | null; counts: RedactionCounts; createdAt: string }[];
  /** Everything hidden on the case so far. */
  total: RedactionCounts;
}

function addCounts(into: RedactionCounts, counts: RedactionCounts) {
  for (const [type, n] of Object.entries(counts) as [PersonalNumberType, number][]) {
    if (typeof n === "number" && n > 0) into[type] = (into[type] ?? 0) + n;
  }
}

/** What was hidden before text went to an AI model, as counts (feature 13.4). The values are never
 * stored: only how many of each kind. */
export class AiRedactionSvc {
  /** Records one chat turn's tally. Best effort: a failed write never fails the turn. Nothing is
   * written when nothing was hidden. */
  static async recordTurn(input: {
    tally: Map<PersonalNumberType, number>;
    userId: string;
    caseId?: string | null;
    consultationId?: string | null;
    messageId?: string | null;
    feature?: string;
  }): Promise<void> {
    const counts = tallyToCounts(input.tally);
    if (!Object.keys(counts).length) return;
    try {
      await prisma.aiRedactionCount.create({
        data: {
          userId: input.userId,
          caseId: input.caseId ?? null,
          consultationId: input.consultationId ?? null,
          messageId: input.messageId ?? null,
          feature: input.feature ?? "chat",
          counts,
        },
      });
    } catch (err) {
      logger.warn("AI redaction count not recorded", { err, messageId: input.messageId });
    }
  }

  /** GET /api/my-cases/:caseId/ai-redactions — for anyone who can open the case. */
  static async listForCase(caseId: string, userId: string): Promise<AiRedactionView> {
    await CaseAccess.loadAccessibleCase(caseId, userId);
    const rows = await prisma.aiRedactionCount.findMany({
      where: { caseId },
      orderBy: { createdAt: "asc" },
      select: { messageId: true, consultationId: true, counts: true, createdAt: true },
      take: 5000,
    });
    const total: RedactionCounts = {};
    const byMessage = new Map<string, AiRedactionView["messages"][number]>();
    for (const row of rows) {
      const counts = (row.counts ?? {}) as RedactionCounts;
      addCounts(total, counts);
      if (!row.messageId) continue;
      const entry = byMessage.get(row.messageId) ?? { messageId: row.messageId, consultationId: row.consultationId, counts: {}, createdAt: row.createdAt.toISOString() };
      addCounts(entry.counts, counts);
      byMessage.set(row.messageId, entry);
    }
    return { messages: [...byMessage.values()], total };
  }
}

export default AiRedactionSvc;

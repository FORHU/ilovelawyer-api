import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import { openMessages } from "../utils/message-content";
import type { StepTranslations, TranslationLanguage } from "../utils/trace-translation";

export interface TraceEventInsert {
  /** Null for a run that belongs to a pane, not a chat. */
  consultationId: string | null;
  caseId: string | null;
  organizationId: string | null;
  /** What produced the run — see TRACE_SOURCES. */
  source: string;
  turnId: string;
  userId: string | null;
  sessionId: string;
  type: string;
  summary: string;
  summaryLanguage?: string | null;
  translations?: StepTranslations;
  createdAt: Date;
}

export interface TurnHeader {
  turnId: string;
  source: string;
  userId: string | null;
  firstSeq: number;
  startedAt: Date;
  eventCount: number;
}

/** A turn header list longer than this is cut to the newest turns. A pager over hundreds of turns
 * is already past what the pane can usefully show, and each header is one row, so this is a
 * guard against an unbounded response rather than a limit anyone should reach. */
export const MAX_TURN_HEADERS = 500;

export default class TraceRepo {
  static async insertEvent(event: TraceEventInsert) {
    return prisma.consultationTraceEvent.create({ data: event, select: { seq: true } });
  }

  /** One header per turn of the case that has any trace, newest first — across all of the case's
   * consultations, since on a shared case several members each have their own. */
  static async listTurnHeaders(caseId: string): Promise<TurnHeader[]> {
    const groups = await prisma.consultationTraceEvent.groupBy({
      by: ["turnId", "userId", "source"],
      where: { caseId },
      _min: { seq: true, createdAt: true },
      _count: { _all: true },
      orderBy: { _min: { seq: "desc" } },
      take: MAX_TURN_HEADERS,
    });
    return groups.map((g) => ({
      turnId: g.turnId,
      source: g.source,
      userId: g.userId,
      firstSeq: g._min.seq!,
      startedAt: g._min.createdAt!,
      eventCount: g._count._all,
    }));
  }

  /** Events of one turn in order. `afterSeq` is the resume cursor for a pane that is polling a
   * turn still being generated: it asks only for what it has not seen. */
  static async listTurnEvents(caseId: string, turnId: string, afterSeq = 0) {
    return prisma.consultationTraceEvent.findMany({
      where: { caseId, turnId, seq: { gt: afterSeq } },
      orderBy: { seq: "asc" },
      select: { id: true, seq: true, type: true, summary: true, summaryLanguage: true, translations: true, userId: true, createdAt: true },
    });
  }

  /** Adds each step's text in `language` to its row, beside any other language already there. */
  static async saveTranslations(language: TranslationLanguage, texts: ReadonlyMap<string, string>): Promise<void> {
    if (texts.size === 0) return;
    await prisma.$executeRaw`
      UPDATE "ConsultationTraceEvent" AS e
      SET "translations" = COALESCE(e."translations", '{}'::jsonb) || jsonb_build_object(${language}::text, t.text)
      FROM (VALUES ${Prisma.join([...texts].map(([id, text]) => Prisma.sql`(${id}::text, ${text}::text)`))}) AS t(id, text)
      WHERE e."id" = t.id`;
  }

  /** Display data for the pane's turn headers: what was asked (the user Message's text) and
   * who asked (name joined now, so a rename shows up and a removed user reads as former). */
  static async promptsByMessageId(messageIds: string[]) {
    if (messageIds.length === 0) return new Map<string, string>();
    const rows = await prisma.message.findMany({
      where: { id: { in: messageIds } },
      select: { id: true, content: true },
    });
    return new Map(openMessages(rows).map((r) => [r.id, r.content]));
  }

  /** The organization a case belongs to, for tagging a pane run's trace: null for a personal case,
   * undefined when there is no such case (nothing to attach a trace to). */
  static async caseOrganizationId(caseId: string): Promise<string | null | undefined> {
    const row = await prisma.case.findUnique({ where: { id: caseId }, select: { organizationId: true } });
    return row ? row.organizationId : undefined;
  }

  static async namesByUserId(userIds: string[]) {
    if (userIds.length === 0) return new Map<string, string | null>();
    const rows = await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } });
    return new Map(rows.map((r) => [r.id, r.name]));
  }
}

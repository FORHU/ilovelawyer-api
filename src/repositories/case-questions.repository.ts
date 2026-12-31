import { CaseQuestionsStatus, Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import { openIntakeField, sealIntakeField } from "../utils/intake-field-crypto";
import type { QuestionPlan } from "../utils/client-questions-plan";
import IntakeChatRepo from "./intake-chat.repository";
import HttpError from "../utils/http-error";

/** Bound into the sealed value, as IntakeMessage's labels are. */
export const CASE_QUESTIONS_PLAN = "CaseQuestions.plan";

export interface CaseQuestionsRow {
  caseId: string;
  status: CaseQuestionsStatus;
  total: number;
  /** Null while PLANNING, or when the stored list can't be opened (logged by openIntakeField). */
  plan: QuestionPlan | null;
  updatedAt: Date;
}

export function openPlan(stored: string | null): QuestionPlan | null {
  if (!stored) return null;
  const opened = openIntakeField(stored, CASE_QUESTIONS_PLAN);
  if (!opened) return null;
  try {
    return JSON.parse(opened) as QuestionPlan;
  } catch {
    return null;
  }
}

/** A case's Questions list (CaseQuestions): sealed on the way in, opened on the way out. */
export default class CaseQuestionsRepo {
  static async find(caseId: string): Promise<CaseQuestionsRow | null> {
    const row = await prisma.caseQuestions.findUnique({ where: { caseId } });
    return row ? { caseId: row.caseId, status: row.status, total: row.total, plan: openPlan(row.plan), updatedAt: row.updatedAt } : null;
  }

  /** Several cases' lists at once, for the case list's progress. Keyed by case id. */
  static async findMany(caseIds: string[]): Promise<Map<string, CaseQuestionsRow>> {
    if (!caseIds.length) return new Map();
    const rows = await prisma.caseQuestions.findMany({ where: { caseId: { in: caseIds } } });
    return new Map(rows.map((row) => [row.caseId, { caseId: row.caseId, status: row.status, total: row.total, plan: openPlan(row.plan), updatedAt: row.updatedAt }]));
  }

  /** Marks the list as being written. False when another request got there first (the row exists). */
  static async claim(caseId: string): Promise<boolean> {
    try {
      await prisma.caseQuestions.create({ data: { caseId, status: "PLANNING" } });
      return true;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return false;
      throw err;
    }
  }

  static async save(caseId: string, data: { status: CaseQuestionsStatus; total: number; plan: QuestionPlan }): Promise<void> {
    await prisma.caseQuestions.update({
      where: { caseId },
      data: { status: data.status, total: data.total, plan: sealIntakeField(JSON.stringify(data.plan), CASE_QUESTIONS_PLAN, true) },
    });
  }

  static async saveConversation(caseId: string, organizationId: string, userId: string, input: {
    after: string | null; messageId: string; text?: string; reply: string; suggestions?: string[]; previous: CaseQuestionsRow | null; plan?: QuestionPlan;
    place?: { jurisdiction?: string | null; ukJurisdiction?: string | null; outsideUk?: boolean };
  }): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
      if (!await IntakeChatRepo.appendConversation(tx, caseId, userId, input.after, input.messageId, input.text, input.reply, input.suggestions)) return false;
      if (input.plan) {
        const plan = sealIntakeField(JSON.stringify(input.plan), CASE_QUESTIONS_PLAN, true);
        const total = input.plan.questions.length;
        const status: CaseQuestionsStatus = input.plan.questions.some((q) => q.status === "OPEN") ? "OPEN" : "DONE";
        const data = { plan, total, status };
        const written = input.previous
          ? await tx.caseQuestions.updateMany({ where: { caseId, updatedAt: input.previous.updatedAt },
            data: { ...data, updatedAt: new Date(Math.max(Date.now(), input.previous.updatedAt.getTime() + 1)) } })
          : await tx.caseQuestions.createMany({ data: [{ caseId, ...data }], skipDuplicates: true });
        if (!written.count) throw new HttpError("Your case has changed. Please try again.", 409, "QUESTION_NOT_CURRENT");
      }
      if (input.text || input.place) await tx.case.update({ where: { id: caseId, organizationId },
        data: { ...input.place, lawyerReadiness: Prisma.DbNull } });
      return true;
    });
  }

  static async revise(caseId: string, seen: Date, data: { status: CaseQuestionsStatus; total: number; plan: QuestionPlan }, db: Prisma.TransactionClient = prisma): Promise<boolean> {
    const updated = await db.caseQuestions.updateMany({
      where: { caseId, updatedAt: seen },
      data: { ...data, plan: sealIntakeField(JSON.stringify(data.plan), CASE_QUESTIONS_PLAN, true),
        updatedAt: new Date(Math.max(Date.now(), seen.getTime() + 1)) },
    });
    return updated.count === 1;
  }

  /** This message is already in the transcript. Only commit the reviewed file change. */
  static async saveReviewed(caseId: string, organizationId: string, seen: Date, plan: QuestionPlan,
    place?: { jurisdiction?: string | null; ukJurisdiction?: string | null; outsideUk?: boolean }) {
    return prisma.$transaction(async tx => {
      const status = plan.questions.some(q => q.status === "OPEN") ? "OPEN" : "DONE";
      if (!await CaseQuestionsRepo.revise(caseId, seen, { plan, status, total: plan.questions.length }, tx)) return false;
      if (place) await tx.case.update({ where: { id: caseId, organizationId }, data: { ...place, lawyerReadiness: Prisma.DbNull } });
      return true;
    });
  }

  /** Saves an answer's change to the list only if nothing else saved one since `seen` (when it was
   * read): two quick answers never overwrite each other. False when another got there first. */
  static async saveIfUnchanged(caseId: string, seen: Date, data: { status: CaseQuestionsStatus; total: number; plan: QuestionPlan }, exchange: {
    userId: string; organizationId: string; asked: string; said: string; messageId: string; reply?: string;
    place?: { ukJurisdiction?: string | null; outsideUk?: boolean; jurisdiction?: string | null };
    refresh: boolean;
  }): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.caseQuestions.updateMany({
        where: { caseId, updatedAt: seen },
        data: { ...data, plan: sealIntakeField(JSON.stringify(data.plan), CASE_QUESTIONS_PLAN, true), updatedAt: new Date(Math.max(Date.now(), seen.getTime() + 1)) },
      });
      if (!count) return false;
      await IntakeChatRepo.createExchange(tx, caseId, exchange.userId, exchange.asked, exchange.said, exchange.messageId, exchange.reply);
      if (exchange.place || exchange.refresh) {
        await tx.case.update({ where: { id: caseId, organizationId: exchange.organizationId }, data: { ...exchange.place, lawyerReadiness: Prisma.DbNull } });
      }
      return true;
    });
  }

  /** Drops a list being written that failed or was abandoned, so the next start writes it again. */
  static async release(caseId: string): Promise<void> {
    await prisma.caseQuestions.deleteMany({ where: { caseId, status: "PLANNING" } });
  }
}

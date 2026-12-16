import prisma from "../lib/prisma";
import type { Prisma } from "@prisma/client";
import type { CaseIntake } from "../types/client-intake";
import { applyFactEdits, participantNameReplacement } from "../utils/client-question-turn";
import { openPlan } from "./case-questions.repository";
import { introducesSelf, participantKind, plainIntakeSummary } from "../utils/client-intake-extract";
import { openIntakeMessages } from "../utils/intake-message-content";
import { amountCorrection } from "../utils/intake-money";

/** Bumped when the case file's shown wording changes: a file saved before reads as out of date and is read again. */
export const INTAKE_WORDING = 2;

/** What ClientIntakeSvc.generateInner reads to build the prompt: the case's own fields, its
 * parties, and its ACTIVE documents. Caller-scoped by caseId alone — same as
 * ClientOverviewRepo/DocumentRepo.listAllByCase — because by the time a job reaches here,
 * ClientIntakeSvc.beginQueued/scheduleAuto has already resolved the caseId from an access-checked
 * workspace. No consultation lookup: the intake pipeline's own thread is keyed straight to
 * Case.id (IntakeMessage.caseId), so there is nothing to resolve here anymore. */
export interface ClientIntakeCaseSource {
  id: string;
  caseName: string;
  organization?: { tenant: { code: string } } | null;
  caseAreas: string[];
  clientCaseAreas?: string[] | null;
  ukJurisdiction: string | null;
  outsideUk: boolean;
  jurisdiction: string | null;
  clientSide: "CLAIMANT" | "RESPONDENT" | null;
  notes: string | null;
  lawyerReadiness: unknown;
  clientQuestions?: { plan: string | null } | null;
  parties: { name: string; designation: string }[];
  /** clientNote is sealed: open with openDocumentNote. */
  documents: { id: string; name: string; ragStatus: string; clientNote: string | null; clientNoteBy?: "AI" | "CLIENT" | null; noteDisposition?: string | null }[];
}

export default class ClientIntakeRepo {
  static async findCaseForIntake(caseId: string): Promise<ClientIntakeCaseSource | null> {
    return prisma.case.findUnique({
      where: { id: caseId },
      select: {
        id: true,
        caseName: true,
        organization: { select: { tenant: { select: { code: true } } } },
        caseAreas: true,
        clientCaseAreas: true,
        ukJurisdiction: true,
        outsideUk: true,
        jurisdiction: true,
        clientSide: true,
        notes: true,
        lawyerReadiness: true,
        clientQuestions: { select: { plan: true } },
        parties: { select: { name: true, designation: true }, orderBy: { id: "asc" } },
        documents: { where: { status: "ACTIVE" }, select: { id: true, name: true, ragStatus: true, clientNote: true, clientNoteBy: true, noteDisposition: true }, orderBy: { createdAt: "asc" } },
      },
    });
  }

  static async find(caseId: string, db: Prisma.TransactionClient = prisma) {
    const row = await db.caseClientIntake.findUnique({ where: { caseId }, include: { case: { select: {
      caseName: true,
      clientQuestions: { select: { plan: true } },
      intakeMessages: { where: { role: "user" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 1, select: { id: true, content: true } },
    } } } });
    if (!row) return null;
    const { case: source, ...stored } = row;
    const redactionAliases = new Set<string>();
    let summaryDocumentIds: string[] | undefined;
    let wording: number | undefined;
    if (stored.data) {
      const data = stored.data as unknown as CaseIntake & { lastCorrectionMessageId?: string; summaryDocumentIds?: string[]; wording?: number };
      summaryDocumentIds = data.summaryDocumentIds;
      wording = data.wording;
      delete data.summaryDocumentIds;
      delete data.wording;
      const turns = openPlan(source?.clientQuestions?.plan ?? null)?.turns ?? [];
      // A spelling that left the active people list can still occur in old messages or a document.
      for (const turn of turns) for (const edit of turn.edits ?? []) {
        const rename = participantNameReplacement(edit, data.people ?? []);
        if (rename && edit.replace) {
          redactionAliases.add(edit.replace.before);
          redactionAliases.add(rename.before);
        }
      }
      const latestCorrection = turns.filter(t => t.messageId && t.edits?.length).at(-1);
      // A free-text paragraph has no per-claim source. Only show it if the reader
      // had the latest accepted corrections when it wrote that paragraph.
      data.summary = latestCorrection && data.lastCorrectionMessageId !== latestCorrection.messageId ? null : plainIntakeSummary(data.summary);
      delete data.lastCorrectionMessageId;
      const opening = openIntakeMessages(source?.intakeMessages ?? [])[0]?.content;
      // Older extractions can contain the opposite of what the opening story explicitly said.
      // Correct the reading before deriving the lists that the client and lawyer see.
      for (const person of data.people ?? []) {
        if (opening && participantKind(person) === "opponent" && introducesSelf(opening, person.name)) {
          person.kind = "unknown";
          data.summary = null;
          if (participantKind({ role: person.role }) === "opponent") person.role = person.text = "unknown";
        }
      }
      const hasCorrection = turns.some(turn => turn.messageId && turn.edits?.length) ||
        data.formFields?.roleAndTerms?.some(item => item.sources.some(source => source.kind === "CLIENT") && amountCorrection(item.text));
      const messages = hasCorrection
        ? await db.intakeMessage.findMany({ where: { caseId, role: "user" }, select: { id: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }) : [];
      const previousNames = (data.people ?? []).map(p => p.name);
      applyFactEdits(data, turns, new Map(messages.map((message, index) => [message.id, index])), source?.caseName);
      for (const name of previousNames) if (!data.people.some(p => p.name === name)) redactionAliases.add(name);
    }
    return { ...stored, summaryDocumentIds, wording, redactionAliases: [...redactionAliases] };
  }

  /** Written once a run produces usable content, or is given up on with `data: null` after a
   * parse failure that leaves nothing to show — see ClientOverviewRepo.saveResult, same shape. */
  static async saveResult(caseId: string, data: { data: CaseIntake | null; fingerprint: string; lastCorrectionMessageId?: string; summaryDocumentIds: string[] }) {
    const snapshot = data.data && { ...data.data, lastCorrectionMessageId: data.lastCorrectionMessageId, summaryDocumentIds: data.summaryDocumentIds, wording: INTAKE_WORDING };
    await prisma.caseClientIntake.upsert({
      where: { caseId },
      create: { caseId, generatedAt: new Date(), data: snapshot as object | undefined, fingerprint: data.fingerprint },
      update: { generatedAt: new Date(), data: snapshot as object | undefined, fingerprint: data.fingerprint },
    });
  }

  /** Same daily-cap bookkeeping as ClientOverviewRepo.claimDailyRun, kept separate so the
   * intake's own cap never contends with the (to-be-retired) overview's. */
  static async claimDailyRun(caseId: string, today: Date, cap: number): Promise<{ leftToday: number } | null> {
    const existing = await prisma.caseClientIntake.findUnique({ where: { caseId }, select: { runDay: true, runsOnDay: true } });
    if (!existing) {
      await prisma.caseClientIntake.create({ data: { caseId, runDay: today, runsOnDay: 1 } });
      return { leftToday: cap - 1 };
    }
    const sameDay = existing.runDay && isSameUtcDate(existing.runDay, today);
    const usedSoFar = sameDay ? existing.runsOnDay : 0;
    if (usedSoFar >= cap) return null;
    await prisma.caseClientIntake.update({ where: { caseId }, data: { runDay: today, runsOnDay: usedSoFar + 1 } });
    return { leftToday: cap - (usedSoFar + 1) };
  }

  static usedToday(stored: { runDay: Date | null; runsOnDay: number } | null): number {
    return stored?.runDay && isSameUtcDate(stored.runDay, new Date()) ? stored.runsOnDay : 0;
  }
}

function isSameUtcDate(a: Date, b: Date): boolean {
  return a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth() && a.getUTCDate() === b.getUTCDate();
}

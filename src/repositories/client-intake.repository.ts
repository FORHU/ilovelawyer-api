import prisma from "../lib/prisma";
import { Prisma } from "@prisma/client";
import type { CaseIntake } from "../types/client-intake";
import { applyFactEdits } from "../utils/client-question-turn";
import { openPlan } from "./case-questions.repository";
import { caseDetailsPeople, introducesSelf, participantKind, plainIntakeSummary } from "../utils/client-intake-extract";
import { openIntakeMessages } from "../utils/intake-message-content";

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
  parties: { name: string; designation: string; intakeToolDraft?: boolean | null }[];
  /** clientNote is sealed: open with openDocumentNote. */
  documents: { id: string; name: string; ragStatus: string; clientNote: string | null; clientNoteBy?: "AI" | "CLIENT" | null; noteDisposition?: string | null;
    file?: { s3Key: string | null; filename: string | null } | null }[];
}

export default class ClientIntakeRepo {
  static async findCaseForIntake(caseId: string, includeFiles = false, organizationId?: string): Promise<ClientIntakeCaseSource | null> {
    return prisma.case.findUnique({
      where: { id: caseId, organizationId },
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
        parties: { select: { name: true, designation: true, intakeToolDraft: true }, orderBy: { id: "asc" } },
        documents: { where: { status: "ACTIVE", organizationId }, select: { id: true, name: true, ragStatus: true, clientNote: true, clientNoteBy: true, noteDisposition: true,
          ...(includeFiles && { file: { select: { s3Key: true, filename: true } } }) }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
      },
    });
  }

  static async find(caseId: string, db: Prisma.TransactionClient = prisma, basis?: ClientIntakeCaseSource) {
    const row = await db.caseClientIntake.findUnique({ where: { caseId }, include: { case: { select: {
      caseName: true,
      parties: { select: { name: true, designation: true, intakeToolDraft: true } },
      clientQuestions: { select: { plan: true } },
      intakeMessages: { where: { role: "user" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 1, select: { id: true, content: true } },
    } } } });
    if (!row) return null;
    const { case: linked, ...stored } = row;
    const source = basis ?? linked;
    const redactionAliases = new Set<string>();
    let messageDigests: Record<string, string> | undefined;
    if (stored.data) {
      const data = stored.data as unknown as CaseIntake & { lastCorrectionMessageId?: string; messageDigests?: Record<string, string> };
      messageDigests = data.messageDigests;
      delete data.messageDigests;
      if (source?.parties) {
        const filed = caseDetailsPeople(source.parties, (data.people ?? []).filter(p => p.sources.some(s => s.kind !== "CASE_DETAILS")));
        data.people = (data.people ?? []).flatMap(person => {
          if (!person.sources.some(s => s.kind === "CASE_DETAILS") || filed.some(p =>
            p.name.toLowerCase() === person.name.toLowerCase() && (p.role === person.role || participantKind(p) === participantKind(person)))) return [person];
          const sources = person.sources.filter(s => s.kind !== "CASE_DETAILS");
          return sources.length ? [{ ...person, sources }] : [];
        });
        for (const p of source.parties) if (p.intakeToolDraft) redactionAliases.add(p.name);
      }
      const turns = openPlan(source?.clientQuestions?.plan ?? null)?.turns ?? [];
      // A spelling that left the active people list can still occur in old messages or a document.
      for (const turn of turns) for (const edit of turn.edits ?? []) {
        if (edit.replace && edit.people?.some(p => p.name === edit.replace!.after)) redactionAliases.add(edit.replace.before);
      }
      const latestCorrection = turns.filter(t => t.messageId && t.edits?.length).at(-1);
      // A free-text paragraph has no per-claim source. Only show it if the reader
      // had the latest accepted corrections when it wrote that paragraph.
      data.summary = latestCorrection && data.lastCorrectionMessageId !== latestCorrection.messageId ? null : plainIntakeSummary(data.summary);
      delete data.lastCorrectionMessageId;
      const opening = openIntakeMessages(linked?.intakeMessages ?? [])[0]?.content;
      // Older extractions can contain the opposite of what the opening story explicitly said.
      // Correct the reading before deriving the lists that the client and lawyer see.
      for (const person of data.people ?? []) {
        if (opening && participantKind(person) === "opponent" && introducesSelf(opening, person.name)) {
          person.kind = "unknown";
          data.summary = null;
          if (participantKind({ role: person.role }) === "opponent") person.role = person.text = "unknown";
        }
      }
      const messages = turns.some(turn => turn.messageId && turn.edits?.length)
        ? await db.intakeMessage.findMany({ where: { caseId, role: "user" }, select: { id: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }) : [];
      applyFactEdits(data, turns, new Map(messages.map((message, index) => [message.id, index])), source?.caseName);
    }
    return { ...stored, messageDigests, redactionAliases: [...redactionAliases] };
  }

  /** A delayed or redelivered run may replace only the snapshot it read. The
   * unique case ID also arbitrates two workers racing to publish the first file. */
  static async saveResult(caseId: string, data: { data: CaseIntake; fingerprint: string; lastCorrectionMessageId?: string; messageDigests?: Record<string, string> },
    expected: { generatedAt: Date | null; fingerprint: string | null } | null) {
    const generatedAt = new Date(Math.max(Date.now(), (expected?.generatedAt?.getTime() ?? 0) + 1));
    const snapshot = { ...data.data, generatedAt: generatedAt.toISOString(), lastCorrectionMessageId: data.lastCorrectionMessageId, messageDigests: data.messageDigests };
    const write = { generatedAt, data: snapshot as object, fingerprint: data.fingerprint };
    try {
      await prisma.caseClientIntake.upsert({
        where: { caseId, generatedAt: expected?.generatedAt ?? null, fingerprint: expected?.fingerprint ?? null },
        create: { caseId, ...write },
        update: write,
      });
      return true;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && (err.code === "P2002" || err.code === "P2025")) return false;
      throw err;
    }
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

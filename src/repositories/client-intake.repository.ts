import { withoutUnnamedTwins } from "../utils/intake-people";
import prisma from "../lib/prisma";
import { Prisma } from "@prisma/client";
import type { CaseIntake, IntakeSource } from "../types/client-intake";
import { applyFactEdits, participantNameReplacement } from "../utils/client-question-turn";
import { openPlan } from "./case-questions.repository";
import { caseDetailsPeople, deriveFormFields, introducesSelf, normaliseEntityName, participantKind, plainIntakeSummary } from "../utils/client-intake-extract";
import { openIntakeMessages } from "../utils/intake-message-content";
import { containsSourceQuote, currentDocumentSource, INTAKE_SOURCE_VALIDATION_VERSION, type DocumentRevision } from "../utils/intake-document-provenance";
import { formNoteRevision, formNoteText, isFormNote, isFormParty } from "../utils/intake-form-note";
import type { LineTranslations, SavedTranslations, TranslationLanguage } from "../utils/intake-translation";
import DocumentChunkRepo from "./document-chunk.repository";
import { createHash } from "crypto";

/** Bumped when the case file's shown wording changes: a file saved before reads as out of date and is read again. */
export const INTAKE_WORDING = 4;

/** Whether a saved file shows the client's raw words rather than the case file's. */
export function isOldWording(wording: number | undefined): boolean {
  return (wording ?? 0) < 2;
}

/** Whether a saved file was read before version 3, which added the case form's note as a source. What
 * it says still holds, so it's worth reading again but isn't out of date. */
export function lacksFormNote(wording: number | undefined, notes: string | null | undefined): boolean {
  return (wording ?? 0) < 3 && !!formNoteText(notes);
}

/** Whether a saved file's reader knew which documents were transcripts of recordings (version 4). */
export function knewRecordings(wording: number | undefined): boolean {
  return (wording ?? 0) >= 4;
}

/** What ClientIntakeSvc.generateInner reads to build the prompt: the case's own fields, its
 * parties, and its ACTIVE documents. Caller-scoped by caseId alone — same as
 * ClientOverviewRepo/DocumentRepo.listAllByCase — because by the time a job reaches here,
 * ClientIntakeSvc.beginQueued/scheduleAuto has already resolved the caseId from an access-checked
 * workspace. No consultation lookup: the intake pipeline's own thread is keyed straight to
 * Case.id (IntakeMessage.caseId), so there is nothing to resolve here anymore. */
export interface ClientIntakeCaseSource {
  id: string;
  caseName: string;
  titleTranslations?: unknown;
  organization?: { tenant: { code: string }; members?: { user: { name: string | null } }[] } | null;
  caseAreas: string[];
  clientCaseAreas?: string[] | null;
  ukJurisdiction: string | null;
  outsideUk: boolean;
  jurisdiction: string | null;
  /** Off the UK site, the region the client gave (#928). */
  region?: string | null;
  clientSide: "CLAIMANT" | "RESPONDENT" | null;
  notes: string | null;
  lawyerReadiness: unknown;
  clientQuestions?: { plan: string | null } | null;
  parties: { name: string; designation: string; intakeToolDraft?: boolean | null }[];
  /** clientNote is sealed: open with openDocumentNote. */
  documents: { id: string; name: string; mimeType?: string | null; ragStatus: string; extractionRevision?: string | null; clientNote: string | null; clientNoteBy?: "AI" | "CLIENT" | null; noteDisposition?: string | null; evidenceQuestion?: string | null;
    file?: { s3Key: string | null; filename: string | null } | null }[];
}

/** Older READY files predate the extractor's revision column. Their stored chunk contents and
 * coordinates still identify the exact reading without modifying the client's document. */
export async function withDocumentRevisions<T extends DocumentRevision & { ragStatus: string }>(documents: T[], db: Prisma.TransactionClient = prisma): Promise<T[]> {
  const legacy = documents.filter(d => d.ragStatus === "READY" && !d.extractionRevision).map(d => d.id);
  if (!legacy.length) return documents;
  const revisions = await db.$queryRaw<{ id: string; digest: string }[]>`
    SELECT "caseDocumentId" AS id, md5(string_agg(md5(jsonb_build_array(id, "chunkIndex", "pageNumber", "chunkText")::text), '' ORDER BY "chunkIndex", id)) AS digest
    FROM "CaseDocumentChunk" WHERE "caseDocumentId" IN (${Prisma.join(legacy)}) GROUP BY "caseDocumentId"`;
  const byId = new Map(revisions.map(r => [r.id, "legacy-" + r.digest]));
  return documents.map(d => ({ ...d, extractionRevision: d.extractionRevision ?? byId.get(d.id) ?? null }));
}

async function filterChangedClaims(data: CaseIntake, documents: DocumentRevision[], changedMessages: Set<string>, noteRevision: string | null, db: Prisma.TransactionClient) {
  let removed = false;
  const groups = [data.people, data.timeline, data.facts, data.goals, data.concerns, data.questionsForLawyer, data.deadlines,
    data.conflicts, data.storySoFar, data.formFields?.parties, data.formFields?.opponents, data.formFields?.witnesses, data.formFields?.timeline,
    data.formFields?.clientGoals, data.formFields?.relationship, data.formFields?.roleAndTerms, data.formFields?.reasonGiven, data.formFields?.currentStatus];
  // Someone the note named is still a participant when anything else names them, and their name is
  // still redacted. Any other item can say something only the old note did, so it goes.
  for (const group of [data.people, data.formFields?.parties, data.formFields?.opponents, data.formFields?.witnesses]) for (const person of group ?? []) {
    const current = person.sources.filter(s => !isFormNote(s) || s.noteRevision === noteRevision);
    if (current.length === person.sources.length) continue;
    removed = true;
    if (current.length) person.sources = current;
  }
  const chunkIds = new Set<string>();
  for (const group of groups) for (const row of group ?? []) for (const source of row.sources ?? []) {
    if (currentDocumentSource(source, documents)) source.chunkIds!.forEach(id => chunkIds.add(id));
  }
  const chunks = new Map((await DocumentChunkRepo.findTextsByIds([...chunkIds], db)).map(c => [c.id, c]));
  const keep = (row: { sources: IntakeSource[] }) => {
    const valid = (row.sources ?? []).every(s => {
      if (isFormNote(s)) return s.noteRevision === noteRevision;
      if (s.kind !== "DOCUMENT") return !s.messageId || !changedMessages.has(s.messageId);
      if (!currentDocumentSource(s, documents)) return false;
      const coordinates = s.chunkIds!.map(id => chunks.get(id));
      return coordinates.every(c => c && c.caseDocumentId === s.documentId && c.pageNumber === s.page) &&
        containsSourceQuote(coordinates.map(c => c!.chunkText.trim()).join("\n"), s.quote);
    });
    if (!valid) removed = true;
    return valid;
  };
  for (const group of groups) {
    if (group) for (let i = group.length - 1; i >= 0; i--) if (!keep(group[i]!)) group.splice(i, 1);
  }
  if (data.formFields?.incidentTown && !keep(data.formFields.incidentTown)) data.formFields.incidentTown = null;
  if (removed) { data.summary = null; data.missing = []; }
  return removed;
}

export default class ClientIntakeRepo {
  /** #928: the other side the case's overview names, by case, for the case list when the client
   * entered nobody on the form. Only the names, read from the saved file without loading the rest
   * of it; a file from before source checks names nobody. */
  static async otherSideNames(caseIds: string[]): Promise<Map<string, string[]>> {
    if (!caseIds.length) return new Map();
    const rows = await prisma.$queryRaw<{ caseId: string; opponents: unknown }[]>(Prisma.sql`
      SELECT "caseId", "data"->'formFields'->'opponents' AS "opponents" FROM "CaseClientIntake"
      WHERE "caseId" IN (${Prisma.join(caseIds)}) AND ("data"->>'sourceValidationVersion')::text = ${String(INTAKE_SOURCE_VALIDATION_VERSION)}`);
    return new Map(rows.map(row => [row.caseId, (Array.isArray(row.opponents) ? row.opponents : [])
      .map(p => (p && typeof p === "object" && typeof (p as { name?: unknown }).name === "string" ? (p as { name: string }).name.trim() : ""))
      .filter((name, i, all) => name && all.indexOf(name) === i)]));
  }

  static async findCaseForIntake(caseId: string, includeFiles = false, organizationId?: string): Promise<ClientIntakeCaseSource | null> {
    const row = await prisma.case.findUnique({
      where: { id: caseId, organizationId },
      select: {
        id: true,
        caseName: true,
        titleTranslations: true,
        // The client's own account: its name can be the client's in People (#928).
        organization: { select: { tenant: { select: { code: true } }, members: { select: { user: { select: { name: true } } }, orderBy: { createdAt: "asc" }, take: 1 } } },
        caseAreas: true,
        clientCaseAreas: true,
        ukJurisdiction: true,
        outsideUk: true,
        jurisdiction: true,
        region: true,
        clientSide: true,
        notes: true,
        lawyerReadiness: true,
        clientQuestions: { select: { plan: true } },
        parties: { select: { name: true, designation: true, intakeToolDraft: true }, orderBy: { id: "asc" } },
        documents: { where: { status: "ACTIVE", organizationId }, select: { id: true, name: true, mimeType: true, ragStatus: true, extractionRevision: true, clientNote: true, clientNoteBy: true, noteDisposition: true, evidenceQuestion: true,
          ...(includeFiles && { file: { select: { s3Key: true, filename: true } } }) }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
      },
    });
    return row && { ...row, documents: await withDocumentRevisions(row.documents) };
  }

  /** The client's own summary (sealed), or null to go back to the AI's (client-summary.ts). Made
   * with the row when the AI hasn't read the case yet; an AI run never writes these columns. */
  static async saveClientSummary(caseId: string, sealed: string | null) {
    const data = { clientSummary: sealed, clientSummaryAt: sealed ? new Date() : null };
    await prisma.caseClientIntake.upsert({ where: { caseId }, create: { caseId, ...data }, update: data });
  }

  static async find(caseId: string, db: Prisma.TransactionClient = prisma, basis?: ClientIntakeCaseSource) {
    const row = await db.caseClientIntake.findUnique({ where: { caseId }, include: { case: { select: {
      caseName: true, notes: true,
      ...(!basis && { documents: { where: { status: "ACTIVE" as const }, select: { id: true, ragStatus: true, extractionRevision: true } } }),
      parties: { select: { name: true, designation: true, intakeToolDraft: true } },
      clientQuestions: { select: { plan: true } },
      intakeMessages: { where: { role: "user" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, content: true } },
    } } } });
    if (!row) return null;
    const { case: linked, ...stored } = row;
    const source = basis ?? linked;
    const redactionAliases = new Set<string>();
    let summaryDocumentIds: string[] | undefined;
    let wording: number | undefined;
    let misheardNames: string[] | undefined;
    let messageDigests: Record<string, string> | undefined;
    let translations: SavedTranslations | undefined;
    if (stored.data) {
      const data = stored.data as unknown as CaseIntake & { lastCorrectionMessageId?: string; messageDigests?: Record<string, string>; summaryDocumentIds?: string[]; wording?: number; misheardNames?: string[]; translations?: SavedTranslations };
      // Only the client's app shows these; every other reader gets the file as it was written.
      translations = data.translations;
      delete data.translations;
      summaryDocumentIds = data.summaryDocumentIds;
      wording = data.wording;
      delete data.summaryDocumentIds;
      delete data.wording;
      misheardNames = data.misheardNames;
      delete data.misheardNames;
      messageDigests = data.messageDigests;
      delete data.messageDigests;
      if (data.sourceValidationVersion !== INTAKE_SOURCE_VALIDATION_VERSION) {
        return { ...stored, data: null, translations, needsValidation: true, messageDigests, misheardNames, redactionAliases: [...(data.people ?? []).map(p => p.name), ...(misheardNames ?? [])] };
      }
      const docs = basis?.documents ?? await withDocumentRevisions(linked?.documents ?? [], db);
      const messages = openIntakeMessages(linked?.intakeMessages ?? []);
      const currentDigests = new Map(messages.map(m => [m.id, createHash("sha256").update(m.content).digest("hex")]));
      const changed = new Set(Object.keys(messageDigests ?? {}).filter(id => currentDigests.get(id) !== messageDigests![id]));
      const readNames = (data.people ?? []).map(p => p.name);
      const needsValidation = await filterChangedClaims(data, docs.filter(d => d.ragStatus === "READY"), changed, formNoteRevision(source?.notes), db);
      if (needsValidation) data.status = "STALE";
      if (source?.parties) {
        const filed = caseDetailsPeople(source.parties, (data.people ?? []).filter(p => p.sources.some(s => !isFormParty(s))));
        data.people = (data.people ?? []).flatMap(person => {
          if (!person.sources.some(isFormParty) || filed.some(p =>
            normaliseEntityName(p.name) === normaliseEntityName(person.name) && (p.role === person.role || participantKind(p) === participantKind(person)))) return [person];
          const sources = person.sources.filter(s => !isFormParty(s));
          return sources.length ? [{ ...person, sources }] : [];
        });
        for (const p of source.parties) if (p.intakeToolDraft) redactionAliases.add(p.name);
      }
      // A name taken off the form can still be in the client's messages. A filed party keeps its own entry.
      for (const name of [...readNames, ...(misheardNames ?? [])]) if (![...(data.people ?? []), ...(source?.parties ?? [])].some(p => p.name.toLowerCase() === name.toLowerCase())) redactionAliases.add(name);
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
      const opening = messages[0]?.content;
      // Older extractions can contain the opposite of what the opening story explicitly said.
      // Correct the reading before deriving the lists that the client and lawyer see.
      for (const person of data.people ?? []) {
        if (opening && participantKind(person) === "opponent" && introducesSelf(opening, person.name)) {
          person.kind = "unknown";
          data.summary = null;
          if (participantKind({ role: person.role }) === "opponent") person.role = person.text = "unknown";
        }
      }
      const previousNames = (data.people ?? []).map(p => p.name);
      applyFactEdits(data, turns, new Map(messages.map((message, index) => [message.id, index])), source?.caseName);
      for (const name of previousNames) if (!data.people.some(p => p.name === name)) redactionAliases.add(name);
      // A detail the client gave in the Interview can add "landlord" beside the landlord's name.
      const people = withoutUnnamedTwins(data.people ?? []), fields = data.formFields;
      if (people.length < (data.people?.length ?? 0)) {
        data.people = people;
        if (fields) data.formFields = { ...fields, ...deriveFormFields({
          people, timeline: fields.timeline ?? [], goals: fields.clientGoals ?? [], typeOfAction: fields.typeOfAction ?? [], venue: fields.venue ?? null,
          relationship: fields.relationship ?? [], roleAndTerms: fields.roleAndTerms ?? [], reasonGiven: fields.reasonGiven ?? [], currentStatus: fields.currentStatus,
        }) };
      }
    }
    return { ...stored, translations, summaryDocumentIds, wording, misheardNames, messageDigests, needsValidation: (stored.data as unknown as CaseIntake | null)?.status === "STALE", redactionAliases: [...redactionAliases] };
  }

  /** Keeps translated lines with the file they were made from. Nothing is saved when the case has been
   * read again since: the new file has its own lines. */
  static async saveTranslations(caseId: string, generatedAt: Date | null, language: TranslationLanguage, lines: LineTranslations): Promise<void> {
    await prisma.$transaction(async db => {
      await db.$queryRaw`SELECT "caseId" FROM "CaseClientIntake" WHERE "caseId" = ${caseId} FOR UPDATE`;
      const row = await db.caseClientIntake.findUnique({ where: { caseId }, select: { data: true, generatedAt: true } });
      if (!row?.data || row.generatedAt?.getTime() !== generatedAt?.getTime()) return;
      const data = row.data as { translations?: SavedTranslations };
      const translations = { ...data.translations, [language]: { ...data.translations?.[language], ...lines } };
      await db.caseClientIntake.update({ where: { caseId }, data: { data: { ...data, translations } as Prisma.InputJsonValue } });
    });
  }

  /** Whether the saved file was made by a reader that was given the case form's note. */
  static async hasReadFormNote(caseId: string, notes: string | null | undefined): Promise<boolean> {
    const row = await prisma.caseClientIntake.findUnique({ where: { caseId }, select: { data: true } });
    return !!row?.data && !lacksFormNote((row.data as { wording?: number }).wording, notes);
  }

  /** A delayed or redelivered run may replace only the snapshot it read. The
   * unique case ID also arbitrates two workers racing to publish the first file. */
  static async saveResult(caseId: string, data: { data: CaseIntake; fingerprint: string; lastCorrectionMessageId?: string; messageDigests?: Record<string, string>; summaryDocumentIds?: string[]; misheardNames?: string[] },
    expected: { generatedAt: Date | null; fingerprint: string | null } | null,
    documents?: ClientIntakeCaseSource["documents"], owner?: Date) {
    const generatedAt = new Date(Math.max(Date.now(), (expected?.generatedAt?.getTime() ?? 0) + 1));
    const snapshot = { ...data.data, generatedAt: generatedAt.toISOString(), lastCorrectionMessageId: data.lastCorrectionMessageId, messageDigests: data.messageDigests,
      summaryDocumentIds: data.summaryDocumentIds, wording: INTAKE_WORDING, ...(data.misheardNames?.length && { misheardNames: data.misheardNames }) };
    const write = { generatedAt, data: snapshot as object, fingerprint: data.fingerprint };
    try {
      return await prisma.$transaction(async db => {
        if (documents) {
          const active = await db.document.findMany({ where: { caseId, status: "ACTIVE" },
            select: { id: true, name: true, ragStatus: true, extractionRevision: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
          const live = await withDocumentRevisions(active, db);
          if (live.length !== documents.length || live.some((d, i) => {
            const prior = documents[i]!;
            return d.id !== prior.id || d.name !== prior.name || d.ragStatus !== prior.ragStatus || d.extractionRevision !== prior.extractionRevision;
          })) return false;
        }
        if (data.messageDigests) {
          const expectedDigests = data.messageDigests;
          const messages = openIntakeMessages(await db.intakeMessage.findMany({ where: { caseId, role: "user" }, select: { id: true, content: true } }));
          if (messages.length !== Object.keys(expectedDigests).length ||
            messages.some(m => createHash("sha256").update(m.content).digest("hex") !== expectedDigests[m.id])) return false;
        }
        if (owner && !await db.aiGenerationJob.findFirst({ where: { subjectId: caseId, kind: "clientIntake", status: "IN_PROGRESS", startedAt: owner }, select: { id: true } })) return false;
        const previous = await db.caseClientIntake.findUnique({ where: { caseId }, select: { data: true, generatedAt: true, fingerprint: true, createdAt: true } });
        if (previous?.data) {
          if (previous.generatedAt?.getTime() !== expected?.generatedAt?.getTime() || previous.fingerprint !== expected?.fingerprint) return false;
          // Some original files never recorded a generation timestamp. Their row creation is the earliest available date.
          await db.caseClientIntakeRevision.create({ data: { caseId, generatedAt: previous.generatedAt ?? previous.createdAt, fingerprint: previous.fingerprint,
            data: previous.data as Prisma.InputJsonValue } });
        }
        await db.caseClientIntake.upsert({
          where: { caseId, generatedAt: expected?.generatedAt ?? null, fingerprint: expected?.fingerprint ?? null },
          create: { caseId, ...write },
          update: write,
        });
        return true;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2025", "P2034"].includes(err.code)) return false;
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

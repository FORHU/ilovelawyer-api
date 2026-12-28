import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { CaseTimelineEvent, Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import type { ClientWorkspace } from "./client-case.service";
import ClientIntakeRepo from "../repositories/client-intake.repository";
import { assertCaseFilingReviewed } from "./client-filing-audit.service";
import HttpError from "../utils/http-error";
import { openIntakeField, sealIntakeField } from "../utils/intake-field-crypto";
import type { EventFields, EventView, Link } from "../validation/client-timeline.validation";

type Tx = Prisma.TransactionClient;
const include = { links: { orderBy: { position: "asc" as const } } };
type Saved = Prisma.ClientTimelineEventGetPayload<{ include: typeof include }>;
const unavailable = () => new HttpError("Timeline event or evidence not found", 404);
const conflict = () => new HttpError("The timeline has changed. Reload and try again.", 409, "TIMELINE_CONFLICT");
const label = "ClientTimelineEvent.context";

function fieldsOf(row: Saved): EventFields {
  const opened = openIntakeField(row.context, label);
  if (!opened) throw new Error("Could not open saved timeline event");
  const context: Omit<EventFields, "links"> = JSON.parse(opened);
  return { ...context, links: row.links.map((link) => ({ kind: link.kind as Link["kind"], itemId: link.itemId })) };
}
export function presentClientEvent(row: Saved): EventView {
  return {
    ...fieldsOf(row),
    id: row.id,
    revision: row.revision,
    origin: row.origin as EventView["origin"],
    intakeItemId: row.intakeItemId,
  };
}
function legacyView(row: CaseTimelineEvent, documentIds: Set<string>): EventView {
  return {
    id: row.id,
    title: row.title,
    explanation: row.description,
    people: [],
    date: row.occurredOn?.toISOString().slice(0, 10) ?? null,
    datePrecision: row.occurredOn ? "DAY" : "UNKNOWN",
    approximate: false,
    disputed: false,
    origin: "STORED",
    intakeItemId: null,
    revision: 0,
    links: row.documentId && documentIds.has(row.documentId) ? [{ kind: "DOCUMENT", itemId: row.documentId }] : [],
  };
}

// All mutations on the same client case serialize. The scoped lock also prevents an ownership
// change, archive or purge between authorization and insertion. Legacy read routes are untouched.
async function lockCase(tx: Tx, workspace: ClientWorkspace, caseId: string) {
  const rows = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM "Case" WHERE id = ${caseId} AND "organizationId" = ${workspace.id} AND status = 'ACTIVE' AND "clientPurgeAt" IS NULL FOR UPDATE`;
  if (!rows.length) throw unavailable();
}
async function validateLinks(tx: Tx, workspace: ClientWorkspace, caseId: string, links: Link[], previous?: Saved) {
  // Preserve previously validated IDs after their original disappears. An existing unavailable
  // edge may be removed; a new edge must always resolve to a current item in the same case.
  const known = new Set(previous?.links.map((l) => `${l.kind}:${l.itemId}`));
  const fresh = links.filter((link) => !known.has(`${link.kind}:${link.itemId}`));
  const docIds = fresh.filter((l) => l.kind === "DOCUMENT").map((l) => l.itemId);
  const refIds = fresh.filter((l) => l.kind === "REFERENCE").map((l) => l.itemId);
  const [docs, refs] = await Promise.all([
    tx.document.count({ where: { caseId, organizationId: workspace.id, status: "ACTIVE", id: { in: docIds } } }),
    tx.clientEvidenceReference.count({ where: { caseId, id: { in: refIds } } }),
  ]);
  if (docs !== docIds.length || refs !== refIds.length) throw unavailable();
}
async function write(
  tx: Tx,
  caseId: string,
  id: string,
  fields: EventFields,
  origin: EventView["origin"],
  intakeItemId: string | null,
  previous?: Saved,
) {
  const { links, ...context } = fields;
  const protectedContext = sealIntakeField(JSON.stringify(context), label, true);
  const key = { caseId_id: { caseId, id } };
  if (previous) {
    await tx.clientTimelineEvent.update({ where: key, data: { revision: { increment: 1 }, context: protectedContext } });
    await tx.clientTimelineEventLink.deleteMany({ where: { caseId, eventId: id } });
  } else {
    await tx.clientTimelineEvent.create({ data: { caseId, id, origin, intakeItemId, context: protectedContext } });
  }
  if (links.length)
    await tx.clientTimelineEventLink.createMany({
      data: links.map((link, position) => ({ ...link, caseId, eventId: id, position })),
    });
  return presentClientEvent(await tx.clientTimelineEvent.findUniqueOrThrow({ where: key, include }));
}

/** The dates the client ticked on a file they added, each an event linked to it. One alone is under
 * the document's own id, and is the file's date for the lawyer (engagement-evidence.service.ts); a
 * file with several has no one date. */
export async function saveEvidenceDates(tx: Tx, caseId:string, documentId:string, events: {date:string;purpose:string}[]) {
  for (const event of events)
    await write(tx,caseId,events.length > 1 ? randomUUID() : documentId,{title:event.purpose,explanation:null,people:[],date:event.date,datePrecision:"DAY",approximate:false,disputed:false,links:[{kind:"DOCUMENT",itemId:documentId}]},"CLIENT",null);
}

export default class ClientTimeline {
  static list(workspace: ClientWorkspace, caseId: string) {
    return prisma.$transaction(
      async (tx) => {
        const owned = await tx.case.findFirst({
          where: { id: caseId, organizationId: workspace.id, status: "ACTIVE", clientPurgeAt: null },
          select: { id: true },
        });
        if (!owned) throw unavailable();
        const [saved, legacy] = await Promise.all([
          tx.clientTimelineEvent.findMany({ where: { caseId }, include }),
          tx.caseTimelineEvent.findMany({ where: { caseId } }),
        ]);
        const overrides = new Set(saved.map((row) => row.id));
        const untouched = legacy.filter((row) => !overrides.has(row.id));
        const docs = await tx.document.findMany({
          where: {
            caseId,
            organizationId: workspace.id,
            status: "ACTIVE",
            id: { in: untouched.flatMap((row) => (row.documentId ? [row.documentId] : [])) },
          },
          select: { id: true },
        });
        const ids = new Set(docs.map((doc) => doc.id));
        return [...saved.map(presentClientEvent), ...untouched.map((row) => legacyView(row, ids))].sort(
          (a, b) =>
            Number(a.date === null) - Number(b.date === null) ||
            (a.date ?? "").localeCompare(b.date ?? "") ||
            a.id.localeCompare(b.id),
        );
      },
      { isolationLevel: "RepeatableRead" },
    );
  }

  static add(
    workspace: ClientWorkspace,
    caseId: string,
    id: string,
    fields: EventFields,
    intakeItemId: string | null = null,
  ) {
    return prisma.$transaction(async (tx) => {
      await lockCase(tx, workspace, caseId);
      const current = await tx.clientTimelineEvent.findUnique({ where: { caseId_id: { caseId, id } }, include });
      const origin = intakeItemId ? "INTAKE" : "CLIENT";
      if (current) {
        if (
          current.origin === origin &&
          current.intakeItemId === intakeItemId &&
          isDeepStrictEqual(fieldsOf(current), fields)
        )
          return presentClientEvent(current);
        throw conflict();
      }
      if (await tx.caseTimelineEvent.findFirst({ where: { caseId, id }, select: { id: true } })) throw conflict();
      if (intakeItemId) {
        if (
          await tx.clientTimelineEvent.findUnique({
            where: { caseId_intakeItemId: { caseId, intakeItemId } },
            select: { id: true },
          })
        )
          throw conflict();
        await assertCaseFilingReviewed(caseId, tx);
        const intake = await ClientIntakeRepo.find(caseId, tx);
        const timeline = (intake?.data as { timeline?: { id: string }[] } | null)?.timeline;
        if (!Array.isArray(timeline) || timeline.filter((item) => item?.id === intakeItemId).length !== 1) throw conflict();
      }
      await validateLinks(tx, workspace, caseId, fields.links);
      return write(tx, caseId, id, fields, origin, intakeItemId);
    });
  }

  static edit(workspace: ClientWorkspace, caseId: string, id: string, revision: number, fields: EventFields) {
    return prisma.$transaction(async (tx) => {
      await lockCase(tx, workspace, caseId);
      const current = await tx.clientTimelineEvent.findUnique({ where: { caseId_id: { caseId, id } }, include });
      if (current) {
        if (
          isDeepStrictEqual(fieldsOf(current), fields) &&
          (revision === current.revision || revision + 1 === current.revision)
        )
          return presentClientEvent(current);
        if (revision !== current.revision) throw conflict();
      } else {
        if (!(await tx.caseTimelineEvent.findFirst({ where: { caseId, id }, select: { id: true } }))) throw unavailable();
        if (revision !== 0) throw conflict();
      }
      await validateLinks(tx, workspace, caseId, fields.links, current ?? undefined);
      return write(
        tx,
        caseId,
        id,
        fields,
        (current?.origin as EventView["origin"]) ?? "STORED",
        current?.intakeItemId ?? null,
        current ?? undefined,
      );
    });
  }
}

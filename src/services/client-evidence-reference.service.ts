import type { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import HttpError from "../utils/http-error";
import { openIntakeField, sealIntakeField } from "../utils/intake-field-crypto";
import ClientCaseSvc, { type ClientWorkspace } from "./client-case.service";

export type ReferenceFields = { label: string; heldBy?: string | null; note?: string | null };
export type ReferenceChanges = Partial<ReferenceFields> & { revision: number; documentId?: string | null };

const documentSelect = { caseId: true, status: true, file: { select: { s3Key: true, fileStatus: true, deletedAt: true } } } as const;
const include = { document: { select: documentSelect } } as const;
type Row = Prisma.ClientEvidenceReferenceGetPayload<{ include: typeof include }>;

function retainedOriginal(document: Row["document"], caseId: string) {
  return document?.caseId === caseId && document.status === "ACTIVE" && Boolean(document.file?.s3Key?.trim()) &&
    !document.file?.deletedAt && document.file?.fileStatus !== "FOR_DELETION";
}
const unavailable = () => new HttpError("Evidence reference not found", 404);

function protect(fields: Partial<ReferenceFields>) {
  return {
    label: sealIntakeField(fields.label, "ClientEvidenceReference.label", true),
    heldBy: sealIntakeField(fields.heldBy, "ClientEvidenceReference.heldBy", true),
    note: sealIntakeField(fields.note, "ClientEvidenceReference.note", true),
  };
}

function present(row: Row) {
  const attached = retainedOriginal(row.document, row.caseId);
  return {
    id: row.id,
    label: openIntakeField(row.label, "ClientEvidenceReference.label"),
    heldBy: openIntakeField(row.heldBy, "ClientEvidenceReference.heldBy"),
    note: openIntakeField(row.note, "ClientEvidenceReference.note"),
    documentId: attached ? row.documentId : null,
    state: attached ? "ATTACHED" : row.attachedAt ? "UNAVAILABLE" : "AWAITING_ORIGINAL",
    revision: row.revision,
  };
}

export default class ClientEvidenceReferenceSvc {
  static async list(workspace: ClientWorkspace, caseId: string) {
    await ClientCaseSvc.load(workspace, caseId);
    const rows = await prisma.clientEvidenceReference.findMany({ where: { caseId }, include, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    return rows.map(present);
  }

  static async add(workspace: ClientWorkspace, caseId: string, id: string, fields: ReferenceFields) {
    await ClientCaseSvc.load(workspace, caseId);
    const values = protect(fields);
    // A repeated create must keep subsequent edits. The compound identity also keeps retries case-local.
    return prisma.$transaction(async (tx) => {
      await tx.clientEvidenceReference.createMany({ data: [{ ...values, label: values.label!, caseId, id }], skipDuplicates: true });
      return present(await tx.clientEvidenceReference.findUniqueOrThrow({ where: { caseId_id: { caseId, id } }, include }));
    });
  }

  static async update(workspace: ClientWorkspace, caseId: string, id: string, changes: ReferenceChanges) {
    await ClientCaseSvc.load(workspace, caseId);
    return prisma.$transaction(async (tx) => {
      if (changes.documentId) {
        const document = await tx.document.findFirst({ where: { id: changes.documentId, caseId }, select: documentSelect });
        if (!retainedOriginal(document, caseId)) throw new HttpError("Document not found", 404);
      }
      const updated = await tx.clientEvidenceReference.updateMany({
        where: { caseId, id, revision: changes.revision },
        data: {
          ...protect(changes),
          documentId: changes.documentId,
          attachedAt: changes.documentId === undefined ? undefined : changes.documentId ? new Date() : null,
          revision: { increment: 1 },
        },
      });
      const row = await tx.clientEvidenceReference.findUnique({ where: { caseId_id: { caseId, id } }, include });
      if (!row) throw unavailable();
      if (!updated.count) throw new HttpError("The evidence reference changed. Reload before saving.", 409);
      return present(row);
    });
  }
}

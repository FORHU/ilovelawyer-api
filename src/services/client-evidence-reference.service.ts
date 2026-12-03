import type { ClientEvidenceReference, DocumentStatus } from "@prisma/client";
import prisma from "../lib/prisma";
import HttpError from "../utils/http-error";
import { openIntakeField, sealIntakeField } from "../utils/intake-field-crypto";
import ClientCaseSvc, { type ClientWorkspace } from "./client-case.service";

export type ReferenceFields = { label: string; heldBy?: string | null; note?: string | null };
export type ReferenceChanges = Partial<ReferenceFields> & { revision: number; documentId?: string | null };

const include = { document: { select: { status: true } } } as const;
type Row = ClientEvidenceReference & { document: { status: DocumentStatus } | null };
const unavailable = () => new HttpError("Evidence reference not found", 404);

function protect(fields: Partial<ReferenceFields>) {
  return {
    label: sealIntakeField(fields.label, "ClientEvidenceReference.label", true),
    heldBy: sealIntakeField(fields.heldBy, "ClientEvidenceReference.heldBy", true),
    note: sealIntakeField(fields.note, "ClientEvidenceReference.note", true),
  };
}

function present(row: Row) {
  return {
    id: row.id,
    label: openIntakeField(row.label, "ClientEvidenceReference.label"),
    heldBy: openIntakeField(row.heldBy, "ClientEvidenceReference.heldBy"),
    note: openIntakeField(row.note, "ClientEvidenceReference.note"),
    documentId: row.document?.status === "ACTIVE" ? row.documentId : null,
    state: !row.documentId ? "AWAITING_ORIGINAL" : row.document?.status === "ACTIVE" ? "ATTACHED" : "UNAVAILABLE",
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
      if (changes.documentId && !await tx.document.findFirst({ where: { id: changes.documentId, caseId, status: "ACTIVE" }, select: { id: true } })) {
        throw new HttpError("Document not found", 404);
      }
      const updated = await tx.clientEvidenceReference.updateMany({
        where: { caseId, id, revision: changes.revision },
        data: { ...protect(changes), documentId: changes.documentId, revision: { increment: 1 } },
      });
      const row = await tx.clientEvidenceReference.findUnique({ where: { caseId_id: { caseId, id } }, include });
      if (!row) throw unavailable();
      if (!updated.count) throw new HttpError("The evidence reference changed. Reload before saving.", 409);
      return present(row);
    });
  }
}

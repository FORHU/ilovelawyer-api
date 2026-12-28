import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { confirmedDocumentNote } from "../../repositories/document-note.repository";
import { assertCaseFilingReviewed } from "../../services/client-filing-audit.service";
import { presentClientEvent } from "../../services/client-timeline.service";
import { encryptIntakeField, openIntakeField, sealIntakeField } from "../../utils/intake-field-crypto";
import { caseScope, scopeWhere } from "../../utils/workspace";
import type { EventFields, Link } from "../../validation/client-timeline.validation";

export type TransferStatus = "AVAILABLE" | "HELD_ELSEWHERE" | "INELIGIBLE" | "MISSING" | "PENDING" | "COPY_FAILED";
type Source = {
  id: string;
  kind: Link["kind"];
  label: string;
  heldBy: string | null;
  note: string | null;
  noteBy: "AI" | "CLIENT" | null;
  noteDisposition: string | null;
  status: TransferStatus;
  transferId: string | null;
};
export type SnapshotContext = {
  events: (Omit<EventFields, "links"> & { id: string; sourceIds: string[] })[];
  sources: Source[];
};
export type TransferMetadata = {
  versionId?: string;
  sourceDocumentId: string;
  key: string;
  name: string;
  filename: string | null;
  category: string | null;
  fileSize: number | null;
  mimeType: string | null;
  documentType: string | null;
};
export function pack(data: unknown, field: "context" | "metadata") {
  return sealIntakeField(JSON.stringify(data), `ApprovedHandoff.${field}`, true);
}
export function unpack<T>(stored: string, field: "context" | "metadata"): T {
  const text = openIntakeField(stored, `ApprovedHandoff.${field}`);
  if (!text) throw new Error("Could not read approved case snapshot");
  return JSON.parse(text);
}
const sourceKey = (kind: Link["kind"], id: string) => `${kind}:${id}`;

/** Runs inside the repeatable-read approval transaction. Staged uploads and unreviewed AI
 * events have not been placed or confirmed by the client and are outside the approved set. */
export async function captureApprovedHandoff(
  tx: Prisma.TransactionClient,
  source: { id: string; userId: string | null; organizationId: string | null },
  ownedId: string,
  capturedAt: Date,
  selectedIds?: string[],
  pins?: {id: string; fileId: string; key: string; versionId: string}[],
  unreadableIds: string[] = [],
) {
  const caseId = source.id;
  await assertCaseFilingReviewed(caseId, tx);
  const [docs, references, reviewed] = await Promise.all([
    tx.document.findMany({
      where: { caseId, ...scopeWhere(caseScope(source)), status: "ACTIVE", ...(selectedIds && { id: { in: selectedIds } }) },
      include: { file: true },
      orderBy: { id: "asc" },
    }),
    selectedIds ? Promise.resolve([]) : tx.clientEvidenceReference.findMany({ where: { caseId }, orderBy: { id: "asc" } }),
    selectedIds ? Promise.resolve([]) : tx.clientTimelineEvent.findMany({
      where: { caseId, revision: { gt: 0 } },
      include: { links: { orderBy: { position: "asc" } } },
    }),
  ]);
  const sources = new Map<string, Source>();
  const transfers: Prisma.ApprovedHandoffTransferCreateManyInput[] = [];
  for (const doc of docs) {
    const file = doc.file;
    const status =
      doc.ragStatus === "FAILED"
        ? "INELIGIBLE"
        : !file?.s3Key || file.deletedAt || file.fileStatus === "FOR_DELETION"
          ? "MISSING"
          : "PENDING";
    const transferId = status === "PENDING" ? randomUUID() : null;
    const confirmed = selectedIds ? null : confirmedDocumentNote(doc);
    sources.set(sourceKey("DOCUMENT", doc.id), {
      id: randomUUID(),
      kind: "DOCUMENT",
      label: doc.name,
      heldBy: null,
      note: confirmed?.note ?? null,
      noteBy: confirmed?.noteBy ?? null,
      noteDisposition: confirmed?.noteDisposition ?? null,
      status,
      transferId,
    });
    if (transferId && file?.s3Key) {
      const pin = pins?.find(p => p.id === doc.id);
      if (pins && (!pin || pin.key !== file.s3Key || pin.fileId !== file.id || !pin.versionId)) throw new Error("Reviewed object mapping unavailable");
      const metadata: TransferMetadata = {
        ...(pin && {versionId: pin.versionId}),
        sourceDocumentId: doc.id,
        key: file.s3Key,
        name: doc.name,
        filename: file.filename,
        category: doc.category,
        documentType: doc.documentType,
        fileSize: doc.fileSize,
        mimeType: doc.mimeType,
      };
      transfers.push({
        id: transferId,
        caseId: ownedId,
        destinationId: randomUUID(),
        sourceFileId: file.id,
        status,
        metadata: pin ? encryptIntakeField(JSON.stringify(metadata), "ApprovedHandoff.metadata") : pack(metadata, "metadata"),
      });
    }
  }
  if (pins && transfers.length !== pins.length) throw new Error("Reviewed transfer unavailable");
  // ilovelawyer-client#316: the documents left behind at capture (unreadable, or with no stored
  // object), plus the ones a selective request already left out as unreadable when the client sent
  // (never a file the client merely didn't select). Copies that later fail are added when read
  // (unsharedClientDocumentCount).
  const leftOut = new Set(unreadableIds.filter((id) => !selectedIds?.includes(id)));
  await tx.case.update({
    where: { id: ownedId },
    data: { unsharedClientDocumentCount: docs.length - transfers.length + leftOut.size },
  });
  for (const ref of references) {
    const attachment = ref.documentId ? sources.get(sourceKey("DOCUMENT", ref.documentId)) : undefined;
    const note = openIntakeField(ref.note, "ClientEvidenceReference.note") ?? null;
    sources.set(sourceKey("REFERENCE", ref.id), {
      id: randomUUID(),
      kind: "REFERENCE",
      label: openIntakeField(ref.label, "ClientEvidenceReference.label") ?? "",
      heldBy: openIntakeField(ref.heldBy, "ClientEvidenceReference.heldBy") ?? null,
      note,
      noteBy: note ? "CLIENT" : null,
      noteDisposition: note ? "MANUAL" : null,
      status: attachment?.status ?? (ref.attachedAt || ref.documentId ? "MISSING" : "HELD_ELSEWHERE"),
      transferId: attachment?.transferId ?? null,
    });
  }
  const events = reviewed
    .map(presentClientEvent)
    .sort((a, b) => Number(!a.date) - Number(!b.date) || (a.date ?? "").localeCompare(b.date ?? "") || a.id.localeCompare(b.id))
    .map((event) => {
      const sourceIds = event.links.map((link) => {
        const key = sourceKey(link.kind, link.itemId);
        let item = sources.get(key);
        if (!item) {
          item = {
            id: randomUUID(),
            kind: link.kind,
            label: "",
            heldBy: null,
            note: null,
            noteBy: null,
            noteDisposition: null,
            status: "MISSING",
            transferId: null,
          };
          sources.set(key, item);
        }
        return item.id;
      });
      const { title, explanation, people, date, datePrecision, approximate, disputed } = event;
      return { id: event.id, title, explanation, people, date, datePrecision, approximate, disputed, sourceIds };
    });
  const context: SnapshotContext = { events, sources: [...sources.values()] };
  await tx.approvedHandoff.create({ data: { caseId: ownedId, capturedAt, context: pins ? encryptIntakeField(JSON.stringify(context), "ApprovedHandoff.context") : pack(context, "context") } });
  if (transfers.length) await tx.approvedHandoffTransfer.createMany({ data: transfers });
}

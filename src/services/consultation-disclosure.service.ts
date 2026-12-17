import { assertCaseFilingReviewed } from "./client-filing-audit.service";
import { createHash } from "node:crypto";
import CaseAreaSvc from "./case-area.service";
import prisma from "../lib/prisma";
import type { Prisma } from "@prisma/client";
import { openField, encryptField } from "../utils/field-crypto";
import HttpError from "../utils/http-error";
import { redactBrief, redactionPeople } from "../utils/brief-redaction";
import type { ClientWorkspace } from "./client-case.service";
import type { CaseIntake, IntakePackageMessage } from "../types/client-intake";
import IntakeChatRepo from "../repositories/intake-chat.repository";
import ClientIntakeRepo from "../repositories/client-intake.repository";
import ChatRepo from "../repositories/chat.repository";

export interface DisclosureInput {
  note?: string;
  sharedDocumentIds?: string[];
  summaryVersion?: string;
  shareConversation?: boolean;
  conflictNames?: string[];
}
export interface ConsultationDisclosure {
  clientNote?: string;
  summary: string;
  documentIds: string[];
  /** The case's FAILED files when the client sent, which they were told won't reach the lawyer
   * (ilovelawyer-client#316) — counted into the lawyer's unsharedClientDocumentCount. Absent on
   * disclosures frozen before it. */
  unreadableDocumentIds?: string[];
  transcript: IntakePackageMessage[];
  conflictNames: string[];
  lawyerId: string;
}
export type ExcludedReason = "CORRUPTED" | "UNSUPPORTED" | "PROCESSING_FAILED" | "PENDING";
export interface ExcludedDocument {
  id: string;
  name: string;
  reason: ExcludedReason;
}

type StoredFile = { s3Key: string | null; deletedAt: Date | null; fileStatus: string | null } | null;
/** A document whose stored object is gone can't be shared, whatever its read status. */
const hasObject = (file: StoredFile) => !!file?.s3Key && !file.deletedAt && file.fileStatus !== "FOR_DELETION";

/** The case's files that can't be read, or are still being read, and so won't (or may not) reach
 * the lawyer (ilovelawyer-client#316). FAILED files carry #193's failureReason; one whose stored
 * object is gone couldn't be processed either; PENDING ones are still being read when the client
 * sends. Only unreadable files: a READY file the client leaves unselected is never here. On UK/KR a
 * PENDING file can still be selected (it's in the preview's `documents`), so the client app shows
 * it only when it's selected. */
export function excludedFrom(
  documents: { id: string; name: string; ragStatus: string; failureReason: string | null; file: StoredFile }[],
): ExcludedDocument[] {
  return documents.flatMap((d): ExcludedDocument[] => {
    if (d.ragStatus === "FAILED") {
      const reason = d.failureReason === "CORRUPTED" || d.failureReason === "UNSUPPORTED" ? d.failureReason : "PROCESSING_FAILED";
      return [{ id: d.id, name: d.name, reason }];
    }
    if (!hasObject(d.file)) return [{ id: d.id, name: d.name, reason: "PROCESSING_FAILED" }];
    if (d.ragStatus === "PENDING") return [{ id: d.id, name: d.name, reason: "PENDING" }];
    return [];
  });
}

/** excludedFrom for any tenant's client case — what PH's request form loads, since PH has no
 * consultation preview (GET /api/client/cases/:caseId/excluded-documents). */
export async function excludedDocuments(workspace: ClientWorkspace, caseId: string) {
  const source = await prisma.case.findFirst({
    where: { id: caseId, organizationId: workspace.id, status: "ACTIVE", clientPurgeAt: null },
    select: {
      documents: {
        where: { status: "ACTIVE", organizationId: workspace.id },
        select: {
          id: true,
          name: true,
          ragStatus: true,
          failureReason: true,
          file: { select: { s3Key: true, deletedAt: true, fileStatus: true } },
        },
        orderBy: { id: "asc" },
      },
    },
  });
  if (!source) throw new HttpError("Case not found", 404);
  await assertCaseFilingReviewed(caseId);
  return { excludedDocuments: excludedFrom(source.documents) };
}

export function readDisclosure(stored: string): ConsultationDisclosure {
  const json = openField(stored, "ClientRequest.disclosure");
  if (!json)
    throw new HttpError("Consultation sharing record unavailable", 503);
  return JSON.parse(json) as ConsultationDisclosure;
}

export async function consultationPreview(
  workspace: ClientWorkspace,
  caseId: string,
  db: Prisma.TransactionClient = prisma,
) {
  if (!["UK", "KR"].includes(workspace.tenantCode))
    throw new HttpError("Consultation preview unavailable", 404);
  const source = await db.case.findFirst({
    where: {
      id: caseId,
      organizationId: workspace.id,
      status: "ACTIVE",
      clientPurgeAt: null,
    },
    select: {
      caseAreas: true,
      parties: { select: { name: true, designation: true, intakeToolDraft: true } },
      documents: {
        where: { status: "ACTIVE", organizationId: workspace.id },
        select: {
          id: true,
          name: true,
          ragStatus: true,
          failureReason: true,
          file: { select: { s3Key: true, deletedAt: true, fileStatus: true } },
        },
        orderBy: { id: "asc" },
      },
    },
  });
  if (!source) throw new HttpError("Case not found", 404);
  await assertCaseFilingReviewed(caseId, db);
  const stored = await ClientIntakeRepo.find(caseId, db);
  const intake = stored?.data as unknown as CaseIntake | null;
  const people = redactionPeople(source.parties, intake?.people ?? [], "a person", stored?.redactionAliases);
  for (const member of await db.organizationMember.findMany({
    where: { organizationId: workspace.id },
    select: { user: { select: { name: true, username: true } } },
  })) {
    for (const name of [member.user.name, member.user.username])
      if (name) people.push({ name, label: "the client" });
  }
  const fallback =
    workspace.tenantCode === "KR"
      ? "선택한 분야에 대한 상담 요청입니다."
      : "The client requests a consultation about this case.";
  const summary = redactBrief(intake?.summary || fallback, {
    people,
    documentNames: source.documents.map((d) => d.name),
  });
  const documents = source.documents
    .filter((d) => d.ragStatus !== "FAILED" && hasObject(d.file))
    .map(({ id, name }) => ({ id, name }));
  const caseAreas = (await CaseAreaSvc.listActive(workspace.tenantCode, db))
    .filter((area) => source.caseAreas.includes(area.code))
    .map((area) => area.name);
  const requestSummary = workspace.tenantCode === "KR" ? fallback : summary;
  const summaryVersion = createHash("sha256")
    .update(
      JSON.stringify([caseId, requestSummary, caseAreas, summary, documents]),
    )
    .digest("hex");
  // Not in summaryVersion: a file finishing its read would otherwise send the client back to
  // review an unchanged summary (SUMMARY_CHANGED). A file that fails drops out of `documents`,
  // which already changes the version.
  const excludedDocuments = excludedFrom(source.documents);
  return { requestSummary, caseAreas, summary, summaryVersion, documents, excludedDocuments };
}

export async function freezeDisclosure(
  db: Prisma.TransactionClient,
  workspace: ClientWorkspace,
  caseId: string,
  lawyerId: string,
  input: DisclosureInput,
  names: string[],
  reviewedPreview?: Awaited<ReturnType<typeof consultationPreview>>,
) {
  if (reviewedPreview) await assertCaseFilingReviewed(caseId, db);
  const preview = reviewedPreview ?? await consultationPreview(workspace, caseId, db);
  if (input.summaryVersion !== preview.summaryVersion)
    throw new HttpError(
      "Review the updated consultation summary before sending.",
      409,
      "SUMMARY_CHANGED",
    );
  const documentIds = input.sharedDocumentIds!;
  const eligible = new Set(preview.documents.map((d) => d.id));
  if (documentIds.some((id) => !eligible.has(id)))
    throw new HttpError(
      "Choose files from this case.",
      400,
      "INVALID_SHARED_DOCUMENT",
    );
  let transcript: IntakePackageMessage[] = [];
  if (input.shareConversation) {
    let messages: {
      id: string;
      role: string;
      content: string;
      createdAt: Date;
    }[] = await IntakeChatRepo.listByCase(caseId, db);
    if (!messages.length) {
      const legacy = await db.consultation.findFirst({
        where: { caseId },
        orderBy: { createdAt: "desc" },
        select: { id: true },
      });
      if (legacy)
        messages = await ChatRepo.listMessagesByConsultation(legacy.id, db);
    }
    transcript = messages
      .filter((m) => m.role === "user" || m.role === "assistant")
      .map((m) => ({
        id: m.id,
        role: m.role === "user" ? "CLIENT" : "AI",
        text: m.content,
        createdAt: m.createdAt.toISOString(),
      }));
  }
  const snapshot: ConsultationDisclosure = {
    summary: preview.summary,
    clientNote: workspace.tenantCode === "UK" ? input.note?.trim() ?? "" : "",
    documentIds,
    unreadableDocumentIds: preview.excludedDocuments.filter((d) => d.reason !== "PENDING").map((d) => d.id),
    transcript,
    conflictNames: names,
    lawyerId,
  };
  return {
    summary: preview.requestSummary,
    caseAreas: preview.caseAreas,
    stored: encryptField(JSON.stringify(snapshot), "ClientRequest.disclosure"),
  };
}

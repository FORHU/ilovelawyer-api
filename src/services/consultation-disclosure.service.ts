import { createHash } from "node:crypto";
import CaseAreaSvc from "./case-area.service";
import prisma from "../lib/prisma";
import type { Prisma } from "@prisma/client";
import { openField, encryptField } from "../utils/field-crypto";
import HttpError from "../utils/http-error";
import { redactBrief, labelForDesignation } from "../utils/brief-redaction";
import type { ClientWorkspace } from "./client-case.service";
import type { CaseIntake, IntakePackageMessage } from "../types/client-intake";
import IntakeChatRepo from "../repositories/intake-chat.repository";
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
  transcript: IntakePackageMessage[];
  conflictNames: string[];
  lawyerId: string;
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
      parties: { select: { name: true, designation: true } },
      documents: {
        where: { status: "ACTIVE", organizationId: workspace.id },
        select: {
          id: true,
          name: true,
          ragStatus: true,
          file: { select: { s3Key: true, deletedAt: true, fileStatus: true } },
        },
        orderBy: { id: "asc" },
      },
    },
  });
  if (!source) throw new HttpError("Case not found", 404);
  const stored = await db.caseClientIntake.findUnique({
    where: { caseId },
    select: { data: true },
  });
  const intake = stored?.data as unknown as CaseIntake | null;
  const people = source.parties.map((p) => ({
    name: p.name,
    label: labelForDesignation(p.designation),
  }));
  for (const person of intake?.people ?? [])
    if (person.name) people.push({ name: person.name, label: "a person" });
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
    .filter(
      (d) =>
        d.ragStatus !== "FAILED" &&
        d.file?.s3Key &&
        !d.file.deletedAt &&
        d.file.fileStatus !== "FOR_DELETION",
    )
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
  return { requestSummary, caseAreas, summary, summaryVersion, documents };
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

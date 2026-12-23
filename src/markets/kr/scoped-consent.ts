import { createHash } from "node:crypto";
import { Prisma, type KrConsentGeneration } from "@prisma/client";
import prisma from "../../lib/prisma";
import type { ClientWorkspace } from "../../services/client-case.service";
import type { NewClientRequest } from "../../services/client-request.service";
import { consultationPreview, freezeDisclosure, readDisclosure } from "../../services/consultation-disclosure.service";
import LawyerProfileRepo from "../../repositories/lawyer-profile.repository";
import ClientCaseRepo from "../../repositories/client-case.repository";
import ClientRequestRepo from "../../repositories/client-request.repository";
import Matching from "../../services/client-request-matching.service";
import { CLIENT_REQUEST_DIRECT_WINDOW_MS } from "../../constants/client-request.constants";
import { decryptField, encryptField, isEncryptedField } from "../../utils/field-crypto";
import { headOriginal } from "../../utils/s3";
import HttpError from "../../utils/http-error";
import {
  approvalPermissions,
  requestPermissions,
  KR_SCOPED_CONSENT,
  KR_SCOPED_SHARING,
  krSharingVersion,
  scopedIssuance,
} from "./consultation";

type Db = Prisma.TransactionClient;
type Selection = { sharedDocumentIds: string[]; shareConversation: boolean; summaryVersion: string; lawyerId: string };
export type ApprovalConsent = { sharingVersion: string; purposes: string[]; scopeToken: string };
type Binding = { clientId: string; workspaceId: string; caseId: string; lawyerId: string; requestId?: string };
type Pin = { id: string; name: string; key: string; fileId: string; versionId: string };
type Snapshot = { pins: Pin[]; shareConversation: boolean; disclosure: string };
type Token = { binding: Binding; digest: string; expires: number; summaryVersion: string };
const unavailable = () => new HttpError("Consultation unavailable", 404);
export const stale = () => new HttpError("Review the current consultation scope.", 409, "CONSULTATION_SCOPE_STALE");
const wording = () => new HttpError("Review the current consent wording.", 409, "CONSENT_VERSION_STALE");
const required = () => new HttpError("Confirm each required purpose and selection.", 400, "CONSENT_REQUIRED");
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function bodyDigest(value: unknown): string {
  return createHash("sha256")
    .update(
      JSON.stringify(value, (_, v) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
      ),
    )
    .digest("hex");
}
function open<T>(value: string, label: string): T {
  const json = isEncryptedField(value) && decryptField(value, label);
  if (!json) throw stale();
  return JSON.parse(json) as T;
}
function explicit(purposes: string[] | undefined, expected: readonly { purpose: string }[]) {
  if (purposes?.length !== expected.length || !expected.every((p) => purposes.includes(p.purpose))) throw required();
}
function validateSelection(input: Partial<Selection>): asserts input is Selection {
  if (
    !input.lawyerId ||
    !input.summaryVersion ||
    !Array.isArray(input.sharedDocumentIds) ||
    typeof input.shareConversation !== "boolean"
  )
    throw required();
}
function workspaceOf(id: string): ClientWorkspace {
  return { id, role: "OWNER", tenantCode: "KR" };
}
async function transaction<T>(run: (db: Db) => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(run, { isolationLevel: "Serializable", timeout: 30000 });
    } catch (error) {
      if (
        attempt >= 3 ||
        !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        (!["P2034", "P2002"].includes(error.code) && !(error.code === "P2010" && error.meta?.code === "40001"))
      )
        throw error;
    }
  }
}
async function lockCase(db: Db, id: string) {
  await db.$queryRaw`SELECT id FROM "Case" WHERE id = ${id} FOR UPDATE`;
}
export async function renewalContext(
  db: Db,
  ws: ClientWorkspace,
  clientId: string,
  id: string,
  lawyerId?: string,
  caseId?: string,
) {
  if (ws.tenantCode !== "KR") throw unavailable();
  const request = await db.clientRequest.findFirst({
    where: {
      id,
      clientId,
      caseId,
      requestedOnly: true,
      requestedLawyerId: lawyerId,
      consentVersion: KR_SCOPED_CONSENT,
      currentGenerationId: { not: null },
      status: "ROUTED",
      client: { tenant: { code: "KR" } },
      case: { organizationId: ws.id, status: "ACTIVE", clientPurgeAt: null },
    },
    include: { claims: { where: { outcome: null, expiresAt: { gt: new Date() } } } },
  });
  if (!request?.claims.some((c) => c.lawyerId === request.requestedLawyerId)) throw unavailable();
  return request;
}
async function recipient(db: Db, b: Binding) {
  const source = await db.case.findFirst({
    where: {
      id: b.caseId,
      organizationId: b.workspaceId,
      organization: { tenant: { code: "KR" }, members: { some: { userId: b.clientId, status: "ACCEPTED" } } },
      status: "ACTIVE",
      clientPurgeAt: null,
    },
    select: { caseAreas: true },
  });
  if (!source) throw unavailable();
  if (b.requestId) await renewalContext(db, workspaceOf(b.workspaceId), b.clientId, b.requestId, b.lawyerId, b.caseId);
  else {
    const profile = await LawyerProfileRepo.findVerifiedById(b.lawyerId, db);
    if (
      !profile ||
      !Matching.matches(profile, { country: "KR", caseAreas: source.caseAreas, ukJurisdiction: null }) ||
      (await db.lawyerExit.findFirst({ where: { caseId: b.caseId, lawyerId: b.lawyerId } }))
    )
      throw unavailable();
  }
  const lawyer = await db.user.findFirst({
    where: { id: b.lawyerId, tenant: { code: "KR" } },
    select: { id: true, name: true },
  });
  if (!lawyer) throw unavailable();
  return { id: lawyer.id, name: lawyer.name ?? "" };
}
async function material(db: Db, b: Binding, selection: Selection, names: string[], issue = false) {
  const ws = workspaceOf(b.workspaceId);
  const preview = await consultationPreview(ws, b.caseId, db);
  if (issue && preview.summaryVersion !== selection.summaryVersion) throw stale();
  const ids = [...selection.sharedDocumentIds].sort();
  if (!ids.every((id) => preview.documents.some((d) => d.id === id))) throw issue ? unavailable() : stale();
  const docs = await db.document.findMany({
    where: { caseId: b.caseId, organizationId: ws.id, id: { in: ids }, status: "ACTIVE" },
    select: { id: true, name: true, file: { select: { id: true, s3Key: true } } },
    orderBy: { id: "asc" },
  });
  if (docs.length !== ids.length) throw stale();
  const pins: Pin[] = [];
  for (const d of docs) {
    if (!d.file?.s3Key) throw stale();
    const head = await headOriginal(d.file.s3Key).catch((error) => {
      if (error?.name !== "NoSuchBucket" && [404, 405].includes(error?.$metadata?.httpStatusCode)) throw stale();
      throw new HttpError("File storage unavailable. Retry shortly.", 503, "CONSULTATION_STORAGE_UNAVAILABLE");
    });
    if (!head.versionId || head.versionId === "null")
      throw issue
        ? new HttpError("Choose a file with an immutable revision.", 422, "CONSULTATION_REVISION_UNAVAILABLE")
        : stale();
    pins.push({ id: d.id, name: d.name, fileId: d.file.id, key: d.file.s3Key, versionId: head.versionId });
  }
  const frozen = await freezeDisclosure(
    db,
    ws,
    b.caseId,
    b.lawyerId,
    { ...selection, sharedDocumentIds: ids, summaryVersion: preview.summaryVersion },
    names,
    preview,
  );
  const disclosure = readDisclosure(frozen.stored);
  const digest = hash([
    KR_SCOPED_CONSENT,
    KR_SCOPED_SHARING,
    b.clientId,
    b.workspaceId,
    b.caseId,
    b.lawyerId,
    preview.caseAreas,
    disclosure.summary,
    selection.shareConversation,
    disclosure.transcript,
    pins,
  ]);
  return {
    preview,
    frozen,
    digest,
    snapshot: { pins, shareConversation: selection.shareConversation, disclosure: frozen.stored },
  };
}
export async function issueScope(
  ws: ClientWorkspace,
  clientId: string,
  caseId: string,
  input: Selection & { requestId?: string; consentVersion: string; sharingVersion: string },
) {
  if (ws.tenantCode !== "KR" || (!input.requestId && !scopedIssuance())) throw unavailable();
  const binding = { clientId, workspaceId: ws.id, caseId, lawyerId: input.lawyerId, requestId: input.requestId };
  return transaction(async (db) => {
    const lawyer = await recipient(db, binding);
    if (input.consentVersion !== KR_SCOPED_CONSENT || input.sharingVersion !== KR_SCOPED_SHARING) throw wording();
    const value = await material(db, binding, input, [], true);
    const expires = Date.now() + 15 * 60_000;
    const scopeToken = encryptField(
      JSON.stringify({ binding, digest: value.digest, expires, summaryVersion: input.summaryVersion }),
      "KrConsent.scopeToken",
    );
    return {
      scopeToken,
      expiresAt: new Date(expires),
      summary: value.preview.summary,
      documents: value.snapshot.pins.map(({ id, name }) => ({ id, name })),
      shareConversation: input.shareConversation,
      lawyer,
    };
  });
}
async function accept(db: Db, b: Binding, input: Selection, consent: ApprovalConsent | undefined, names: string[]) {
  if (!consent?.scopeToken || !consent.sharingVersion) throw required();
  explicit(consent.purposes, approvalPermissions);
  if (consent.sharingVersion !== KR_SCOPED_SHARING) throw wording();
  const token = open<Token>(consent.scopeToken, "KrConsent.scopeToken");
  if (token.binding.clientId !== b.clientId || token.binding.workspaceId !== b.workspaceId) throw unavailable();
  if (
    bodyDigest(token.binding) !== bodyDigest(b) ||
    token.expires <= Date.now() ||
    token.summaryVersion !== input.summaryVersion
  )
    throw stale();
  const value = await material(db, b, input, names);
  if (value.digest !== token.digest) throw stale();
  return value;
}
async function record(
  db: Db,
  b: Binding,
  id: string,
  input: Selection,
  value: Awaited<ReturnType<typeof material>>,
  renewalDigest?: string,
) {
  const generation = await db.krConsentGeneration.create({
    data: {
      requestId: id,
      caseId: b.caseId,
      clientId: b.clientId,
      workspaceId: b.workspaceId,
      lawyerId: b.lawyerId,
      tenant: "KR",
      consentVersion: KR_SCOPED_CONSENT,
      sharingVersion: KR_SCOPED_SHARING,
      scopeDigest: value.digest,
      summaryVersion: input.summaryVersion,
      snapshot: encryptField(JSON.stringify(value.snapshot), "KrConsent.snapshot"),
      renewalDigest,
      receipts: {
        create: [
          ...(!renewalDigest
            ? requestPermissions.map(({ purpose }) => ({ purpose, version: krSharingVersion(true) }))
            : []),
          ...approvalPermissions.map(({ purpose }) => ({ purpose, version: KR_SCOPED_SHARING })),
        ],
      },
    },
  });
  await db.clientRequest.update({
    where: { id },
    data: { currentGenerationId: generation.id, disclosure: value.frozen.stored },
  });
  await db.auditEvent.create({
    data: {
      caseId: b.caseId,
      actorId: b.clientId,
      action: "client_request.scoped_consent",
      payload: { requestId: id, generationId: generation.id },
    },
  });
}
export async function sendScoped(ws: ClientWorkspace, clientId: string, input: NewClientRequest, key?: string) {
  if (ws.tenantCode !== "KR") throw unavailable();
  if (!key?.trim() || key.length > 200) throw required();
  const digest = bodyDigest(input);
  return transaction(async (db) => {
    const intent = { workspaceId: ws.id, clientId, key };
    const replay = await db.krConsentIntent.findUnique({ where: { workspaceId_clientId_key: intent } });
    if (replay) {
      if (replay.digest !== digest)
        throw new HttpError("This intent has different contents.", 409, "IDEMPOTENCY_CONFLICT");
      return { id: replay.requestId, created: false };
    }
    if (!scopedIssuance()) throw unavailable();
    validateSelection(input);
    if (!input.consentAccepted || !input.sharing) throw required();
    explicit(input.sharing.purposes, requestPermissions);
    if (input.consentVersion !== KR_SCOPED_CONSENT || input.sharing.version !== krSharingVersion(true)) throw wording();
    const b = { clientId, workspaceId: ws.id, caseId: input.caseId, lawyerId: input.lawyerId };
    await lockCase(db, b.caseId);
    await recipient(db, b);
    const names = input.sharing.names.filter(Boolean);
    const value = await accept(db, b, input, input.approvalConsent, names);
    if (await ClientRequestRepo.findOpenForCase(input.caseId, db))
      throw new HttpError("A request is already open.", 409, "REQUEST_ALREADY_OPEN");
    await ClientCaseRepo.clearChosenLawyer(b.caseId, db);
    const now = new Date();
    const request = await db.clientRequest.create({
      data: {
        caseId: b.caseId,
        clientId,
        requestedOnly: true,
        requestedLawyerId: b.lawyerId,
        status: "ROUTED",
        routedAt: now,
        routingExpiresAt: new Date(+now + CLIENT_REQUEST_DIRECT_WINDOW_MS),
        consentVersion: KR_SCOPED_CONSENT,
        consentAcceptedAt: now,
        note: input.note?.trim() ?? "",
        briefGeneratedAt: now,
        brief: {
          summary: value.frozen.summary,
          caseAreas: value.frozen.caseAreas,
          ukJurisdiction: null,
          urgency: "ROUTINE",
          knownDeadline: null,
          clientNote: "",
          generatedAt: now.toISOString(),
          intake: null,
        },
        conflictNames: names.map((n) => encryptField(n, "ClientRequest.conflictNames")),
        sharingConsents: {
          create: requestPermissions.map(({ purpose }) => ({
            purpose,
            version: krSharingVersion(true),
            lawyerId: b.lawyerId,
          })),
        },
      },
    });
    await record(db, b, request.id, input, value);
    await db.krConsentIntent.create({ data: { ...intent, digest, requestId: request.id } });
    return { id: request.id, created: true };
  });
}
export async function renewScoped(
  ws: ClientWorkspace,
  clientId: string,
  id: string,
  input: Selection & { expectedGenerationId: string; approvalConsent: ApprovalConsent },
) {
  return transaction(async (db) => {
    const initial = await renewalContext(db, ws, clientId, id, input.lawyerId);
    await lockCase(db, initial.caseId);
    await db.$queryRaw`SELECT id FROM "ClientRequest" WHERE id = ${id} FOR UPDATE`;
    const request = await renewalContext(db, ws, clientId, id, input.lawyerId);
    const generation = await db.krConsentGeneration.findFirstOrThrow({
      where: { id: request.currentGenerationId!, requestId: id },
    });
    const digest = bodyDigest(input);
    if (generation.renewalDigest === digest) return false;
    if (generation.id !== input.expectedGenerationId) throw stale();
    const b = { clientId, workspaceId: ws.id, caseId: request.caseId, lawyerId: input.lawyerId, requestId: id };
    const value = await accept(db, b, input, input.approvalConsent, readDisclosure(request.disclosure!).conflictNames);
    await renewalContext(db, ws, clientId, id, input.lawyerId);
    await record(db, b, id, input, value, digest);
    return true;
  });
}
type RequestRow = {
  id: string;
  clientId: string;
  caseId: string;
  requestedLawyerId: string | null;
  consentVersion: string;
  currentGenerationId?: string | null;
  status: string;
};
export async function verifyGeneration(db: Db, r: RequestRow, generation: KrConsentGeneration, snapshot: Snapshot) {
  if (
    generation.staleAt ||
    generation.clientId !== r.clientId ||
    generation.caseId !== r.caseId ||
    generation.lawyerId !== r.requestedLawyerId ||
    generation.tenant !== "KR" ||
    generation.consentVersion !== KR_SCOPED_CONSENT ||
    generation.sharingVersion !== KR_SCOPED_SHARING
  )
    throw stale();
  const grants = await db.krGenerationReceipt.count({
    where: {
      generationId: generation.id,
      version: KR_SCOPED_SHARING,
      purpose: { in: approvalPermissions.map((p) => p.purpose) },
    },
  });
  if (grants !== approvalPermissions.length) throw stale();
  const b = {
    clientId: r.clientId,
    workspaceId: generation.workspaceId,
    caseId: r.caseId,
    lawyerId: generation.lawyerId,
  };
  const value = await material(
    db,
    b,
    {
      lawyerId: b.lawyerId,
      sharedDocumentIds: snapshot.pins.map((p) => p.id),
      shareConversation: snapshot.shareConversation,
      summaryVersion: generation.summaryVersion,
    },
    [],
  );
  if (value.digest !== generation.scopeDigest) throw stale();
}
export async function loadGeneration(db: Db, r: RequestRow) {
  if (!r.currentGenerationId) throw stale();
  const generation = await db.krConsentGeneration.findFirst({ where: { id: r.currentGenerationId, requestId: r.id } });
  if (!generation) throw stale();
  return { generation, snapshot: open<Snapshot>(generation.snapshot, "KrConsent.snapshot") };
}
export async function scopedState(r: RequestRow, client: boolean) {
  if (r.consentVersion !== KR_SCOPED_CONSENT) return {};
  const { generation, snapshot } = await loadGeneration(prisma, r);
  let valid = !generation.staleAt;
  if (valid && r.status === "ROUTED") {
    try {
      await verifyGeneration(prisma, r, generation, snapshot);
    } catch (error) {
      if (!(error instanceof HttpError) || (error.code !== "CONSULTATION_SCOPE_STALE" && error.statusCode !== 404))
        throw error;
      valid = false;
      await prisma.krConsentGeneration.updateMany({
        where: { id: generation.id, staleAt: null, request: { status: "ROUTED", currentGenerationId: generation.id } },
        data: { staleAt: new Date() },
      });
    }
  }
  return {
    approvalConsented: valid,
    approvalConsentState: {
      mode: "SCOPED_V1",
      status: valid ? "VALID" : "STALE",
      generationId: generation.id,
      ...(client && {
        sharedDocumentIds: snapshot.pins.map((p) => p.id),
        shareConversation: snapshot.shareConversation,
      }),
    },
  };
}

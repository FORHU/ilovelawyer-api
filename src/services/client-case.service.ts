import { maskResidentNumbers } from "../utils/kr-resident-number";
import { ClientRequestStatus, ClientSide, DocumentFailureReason, DocumentNoteAuthor, OrganizationRole, Prisma, RagStatus } from "@prisma/client";
import { noteReviewOf, openDocumentNote } from "../repositories/document-note.repository";
import ClientCaseRepo, { type ClientCaseRow } from "../repositories/client-case.repository";
import type { CaseData } from "../repositories/case.repository";
import ClientPaymentRepo from "../repositories/client-payment.repository";
import ClientRequestRepo from "../repositories/client-request.repository";
import DocumentRepo from "../repositories/document.repository";
import LawyerProfileRepo from "../repositories/lawyer-profile.repository";
import OrganizationMemberRepo from "../repositories/organization-member.repository";
import ClientBillingSvc from "./client-billing.service";
import CaseSvc from "./case.service";
import IntakeChatSvc from "./intake-chat.service";
import ClientRequestSvc from "./client-request.service";
import { caseAreasOf } from "./client-request-matching.service";
import ClientRequestNotifySvc from "./client-request-notify.service";
import ClientCaseDeletionSvc from "./client-case-deletion.service";
import DocumentSvc, { documentFileUrl, type EvidenceDraftFields } from "./document.service";
import OrganizationSvc from "./organization.service";
import HttpError from "../utils/http-error";
import { emitToUser } from "../lib/socket";
import { CLIENT_HANDOFF_SOCKET_EVENTS, type EngagementDocumentAddedEvent, type EngagementDocumentRemovedEvent } from "../types/client-handoff";
import DocumentExtractionQueue from "../queues/document-extraction.queue";
import { asTenantCode, isTenantCode, type TenantCode } from "../types/tenant-code";
import { JevUnavailableError } from "../utils/typesafeClient";
import {
  readinessCriteria,
  assessLawyerReadiness,
  isLawyerReadinessJevEnabled,
  type ReadinessAssessment,
} from "../utils/lawyer-readiness-jev";
import logger from "../utils/logger";
import MissingEvidenceRepo from "../repositories/missing-evidence.repository";
import CaseTimelineRepo from "../repositories/case-timeline.repository";
import CaseQuestionsRepo from "../repositories/case-questions.repository";
import ClientIntakeRepo from "../repositories/client-intake.repository";
import { ukPlaceChipOf } from "../utils/client-questions-plan";
import { caseProgress } from "../utils/client-case-progress";
import { isShownTitle, shownTitle } from "../utils/intake-translation";
import ClientIntakeSvc from "./client-intake.service";
import ConsentSvc from "./consent.service";
import { DEFAULT_CLIENT_TENANT_CODE } from "../constants/auth.constants";
import { assertClientIntakeOpen, CLIENT_INTAKE_OPEN_TENANTS } from "../constants/client-sites.constants";
import AuthRepo from "../repositories/auth.repository";
import { CLIENT_DOCUMENT_LINK_SECONDS } from "../constants/client-case.constants";
import CaseAreaSvc, { type CaseAreaRef } from "./case-area.service";
import { OTHER_CASE_AREA } from "../constants/case-area.constants";
import { firmScope } from "../utils/workspace";
import { getPresignedUploadUrl } from "../utils/s3";
import { randomUUID } from "crypto";
import { evidenceSyncStatus } from "../utils/evidence-sync-status";
import { suggestNextEvidence } from "../utils/chatWonder";
import { supportsExplicitEvidence } from "../utils/engagement-evidence-policy";
import { defaultCaseLanguage } from "../utils/case-analysis-language";
import { caseFilingReviews } from "./client-filing-audit.service";
import { narrowingScope, type MessageScope } from "../utils/message-scope";
import { openEvidenceQuestion } from "./evidence-question.service";
import { questionFields } from "../utils/evidence-question-plan";

type EngagedLawyer = NonNullable<Awaited<ReturnType<typeof ClientRequestRepo.findEngagedLawyerForCase>>>;

function usesExplicitEvidenceSharing(tenantCode: TenantCode, engaged: EngagedLawyer): boolean {
  return engaged.requestedLawyerId === engaged.lawyerId &&
    supportsExplicitEvidence(tenantCode, engaged.consentVersion, engaged.selectiveDisclosure);
}

/** The client's personal workspace, as clientWorkspaceOf(req) gives it. */
export interface ClientWorkspace {
  id: string;
  role: OrganizationRole;
  tenantCode: TenantCode;
}

export interface NewClientCase {
  title: string;
  /** CaseArea codes, one or more. */
  areas: string[];
  /** One of the UK's three jurisdictions, or null when it isn't known yet. */
  ukJurisdiction: string | null;
  /** Only ever false: "outside the UK" is no longer offered, and true is refused (OUTSIDE_UK_NOT_OFFERED). */
  outsideUk?: boolean;
  where?: string;
  side?: ClientSide | null;
  others?: { name: string; role: string }[];
  /** What happened and what the client wants, as one block of text. */
  notes?: string;
  /** The lawyer the client chose before the case existed (Find a lawyer). */
  chosenLawyerId?: string | null;
}

/** What the client may change on a case they've made. Anything left out stays as it is. */
export interface ClientCaseChanges {
  title?: string;
  /** Replaces the case's areas. */
  areas?: string[];
  ukJurisdiction?: string | null;
  /** As on NewClientCase. Sent alone, false only clears "outside the UK" from an older case. */
  outsideUk?: boolean;
  where?: string;
  side?: ClientSide | null;
  others?: { name: string; role: string }[];
  notes?: string;
}

/** Where a case is: one of the UK's three jurisdictions, or not known yet (ukJurisdiction null,
 * outsideUk false). outsideUk true is only on cases from when "outside the UK" could be picked. */
interface Region {
  ukJurisdiction: string | null;
  outsideUk: boolean;
}

/**
 * The region a create or an edit asks for, or undefined when it leaves the region alone. A UK
 * jurisdiction always clears outsideUk, and a null one means not known yet. "Outside the UK" is no
 * longer offered, as there are no lawyers outside the UK to take the case: outsideUk true is refused.
 */
function regionOf(input: { ukJurisdiction?: string | null; outsideUk?: boolean }): Region | undefined {
  if (input.outsideUk === true) {
    throw new HttpError("Pick England and Wales, Scotland or Northern Ireland.", 400, "OUTSIDE_UK_NOT_OFFERED");
  }
  if (input.ukJurisdiction) return { ukJurisdiction: input.ukJurisdiction, outsideUk: false };
  if (input.ukJurisdiction === null) return { ukJurisdiction: null, outsideUk: false };
  return undefined;
}

/** Nobody has said where the case is yet: no lawyer can be matched until they do. */
const regionUnknown = (row: Region) => !row.ukJurisdiction && !row.outsideUk;

/** Once a lawyer holds the request, their conflict check and quote rest on the case's problem, place
 * and people, so those stop being editable. CONFIRMED and ENGAGED also stop the case being removed. */
const LAWYER_HELD: ClientRequestStatus[] = ["CLAIMED", "QUOTED", "CONFIRMED", "ENGAGED"];
/** Several lawyers (phase 5): a ROUTED request is held once any lawyer has joined it. */
const isHeld = (live: { status: ClientRequestStatus; lawyersOn?: number }) => LAWYER_HELD.includes(live.status) || (live.lawyersOn ?? 0) > 0;
const LAWYER_COMMITTED: ClientRequestStatus[] = ["CONFIRMED", "ENGAGED"];

/** A document as the client app lists it. A Document has no upload time of its own: it's made when
 * the upload is confirmed, so createdAt is when it was uploaded. createdAt stays for older apps. */
export function toDocumentDto(d: {
  category?: string | null;
  folderId?: string | null;
  folder?: { name: string } | null;
  documentType?: string | null;
  evidenceSuggestionId?: string | null;
  evidenceSource?: string | null;
  id: string;
  name: string;
  ragStatus: RagStatus;
  failureReason?: DocumentFailureReason | null;
  fileSize: number | null;
  createdAt: Date;
  clientNote?: string | null;
  clientNoteBy?: DocumentNoteAuthor | null;
  evidenceQuestion?: string | null;
}, tenantCode: TenantCode) {
  return {
    // The evidence step's note on it: drafted by the AI ("AI") until the client writes their own
    // ("CLIENT"). Null note with noteBy "AI" means the AI had nothing useful to say.
    category: d.category ?? null,
    // The folder it's in (Folder, shared with the lawyer app); null = the case's top level.
    folderId: d.folderId ?? null,
    // Its folder's name, for the Folder column; null at the top level, or where the caller didn't
    // load it (a single upload or retry — the case refetch that follows fills it in).
    folderName: d.folder?.name ?? null,
    documentType: d.documentType ?? null,
    evidenceSuggestionId: d.evidenceSuggestionId ?? null,
    evidenceSource: d.evidenceSource ?? null,
    note: openDocumentNote(d.clientNote),
    noteBy: d.clientNoteBy ?? null,
    // The AI's question asked while the file waited to be added, with the client's tap answer (B4).
    question: questionFields(openEvidenceQuestion(d.evidenceQuestion)).question,
    ...(tenantCode === "KR" && { noteReview: noteReviewOf(d) }),
    id: d.id,
    name: d.name,
    status: d.ragStatus,
    // #159: the uploading/processing/done/failed vocabulary the evidence UI wants, alongside the
    // existing `status` field rather than replacing it — older clients keep reading `status`.
    syncStatus: evidenceSyncStatus(d.ragStatus),
    // #193: why a FAILED document couldn't be read (CORRUPTED, UNSUPPORTED, PROCESSING_FAILED).
    failureReason: d.failureReason ?? null,
    size: d.fileSize ?? null,
    uploadedAt: d.createdAt,
    createdAt: d.createdAt,
  };
}

/** The lawyer the client chose first, with what the app checks they take the case on. Null for one
 * no longer listed on the client's site: they can't be asked, so there's nobody to offer. */
function chosenLawyerDto(row: ClientCaseRow, tenantCode: TenantCode) {
  const profile = row.chosenLawyer?.clientRequestProfile;
  if (!row.chosenLawyer || profile?.verificationStatus !== "VERIFIED" || profile.country !== tenantCode) return null;
  return {
    id: row.chosenLawyer.id,
    name: row.chosenLawyer.name ?? "",
    caseAreas: caseAreasOf(profile.practiceAreas.map((a) => a.practiceArea)),
    qualifiedJurisdictions: profile.ukRegistration?.qualifiedJurisdictions ?? [],
  };
}

/** `label` names the case's areas (CaseAreaSvc.labeller). */
function toDto(row: ClientCaseRow, label: (codes: string[]) => CaseAreaRef[], tenantCode: TenantCode) {
  return {
    id: row.id,
    title: shownTitle(row, tenantCode),
    /** In the site's order. A switched-off one the case still has is among them. */
    areas: label(CaseAreaSvc.clientPicks(row)),
    /** The first area's code, for an app that predates several per case. */
    area: CaseAreaSvc.clientPicks(row)[0] ?? OTHER_CASE_AREA,
    /** Null when not known yet, or on an older case marked outside the UK (outsideUk). */
    ukJurisdiction: row.ukJurisdiction,
    /** True only on a case from when "outside the UK" could be picked. */
    outsideUk: row.outsideUk,
    where: row.jurisdiction ?? "",
    /** Off the UK site, the region or province the client gave, apart from the town (#928). */
    region: row.region ?? null,
    notes: row.notes ?? "",
    side: row.clientSide,
    others: row.parties.map((p) => ({ id: p.id, name: p.name, role: p.designation })),
    documents: row.documents.map(d => toDocumentDto(d, tenantCode)),
    chosenLawyer: chosenLawyerDto(row, tenantCode),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export type ClientCaseDto = ReturnType<typeof toDto>;

/** Why a lawyer can't be suggested even with everything known. */
type ReadinessBlock = "OUTSIDE_UK" | "PERSONAL_INJURY";

/** What the client app shows: whether to suggest a lawyer, and what's known and missing. */
export interface LawyerReadiness {
  /** False when USE_JEV_LAWYER_READINESS is off: the app then offers a lawyer as before. */
  enabled: boolean;
  ready: boolean;
  criteria: ReadinessAssessment["criteria"];
  /** The kinds of lawyer the case needs, once Jev has looked: the case areas it's sure of. Empty
   * before then, or when it's sure of none. */
  caseAreas: (CaseAreaRef & { confidence: number })[];
  ukJurisdiction: string | null;
  blockedBy: ReadinessBlock | null;
  /** Jev couldn't be reached this time; nothing is claimed either way. */
  unavailable: boolean;
  checkedAt: string | null;
  /** The AI answer this check read up to. A newer answer means a fresh check. */
  basedOnMessageId: string | null;
}

/** Whether two lists name the same people in the same roles, in any order. */
function samePeople(next: { name: string; role: string }[], current: { name: string; designation: string }[]) {
  const key = (name: string, role: string) => `${name.trim().toLowerCase()}|${role}`;
  const a = next.map((p) => key(p.name, p.role)).sort();
  const b = current.map((p) => key(p.name, p.designation)).sort();
  return a.length === b.length && a.every((k, i) => k === b[i]);
}

function sameSet(a: string[], b: string[]) {
  return a.length === b.length && a.every((x) => b.includes(x));
}

/** "A.pdf", "A.pdf and B.pdf", "A.pdf, B.pdf and C.pdf" */
function listNames(names: string[]) {
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
}

/** What the app shows when a message's documents aren't all READY. */
function notReadyMessage(docs: { name: string; ragStatus: string }[]) {
  const reading = docs.filter((d) => d.ragStatus === "PENDING").map((d) => d.name);
  const failed = docs.filter((d) => d.ragStatus === "FAILED").map((d) => d.name);
  const sentences: string[] = [];
  if (reading.length) sentences.push(`Still reading ${listNames(reading)}. Send again once ${reading.length > 1 ? "they're" : "it's"} ready.`);
  if (failed.length) {
    const them = failed.length > 1 ? "them" : "it";
    sentences.push(`We couldn't read ${listNames(failed)}. Upload ${them} again to use ${them}.`);
  }
  return sentences.join(" ");
}

function unchecked(ukJurisdiction: string | null, site: string, unavailable = false): LawyerReadiness {
  return {
    enabled: true,
    ready: false,
    criteria: readinessCriteria(site).map((c) => ({ key: c.key, label: c.label, met: false, confidence: 0 })),
    caseAreas: [],
    ukJurisdiction,
    blockedBy: null,
    unavailable,
    checkedAt: null,
    basedOnMessageId: null,
  };
}

/**
 * The client app's cases (ilovelawyer-client, USER accounts). A client's case is an ordinary Case
 * in their personal workspace on the client tenant, with one Consultation that the chat runs in,
 * so the AI, document extraction and access rules are the same ones lawyers use. This is a thin,
 * client-shaped layer over CaseSvc, ChatSvc and DocumentSvc. Its own rules: only your own cases,
 * and a case and its AI chat are free (no credits; the chat rate limit bounds it).
 */
export default class ClientCaseSvc {
  /** The workspace every client request runs in, made the first time it's needed, in the account's
   * own site (the one it signed up on). A client never joins an organization, so anything else
   * means the account isn't a plain client. */
  static async workspaceFor(userId: string, name: string): Promise<ClientWorkspace> {
    let member = await OrganizationMemberRepo.findAnyForUser(userId);
    if (!member) {
      try {
        const site = await AuthRepo.findSiteCode(userId);
        await OrganizationSvc.create(userId, name, undefined, site && isTenantCode(site) ? site : DEFAULT_CLIENT_TENANT_CODE, true);
      } catch (err) {
        // Two first requests at once: the other one made it (OrganizationMember.userId is unique).
        if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
      }
      member = await OrganizationMemberRepo.findAnyForUser(userId);
    }
    if (!member || !member.organization.isPersonal || member.status !== "ACCEPTED") {
      throw new HttpError("This account isn't set up as a client account", 409, "NOT_A_CLIENT_WORKSPACE");
    }
    return { id: member.organizationId, role: member.role, tenantCode: asTenantCode(member.organization.tenant.code) };
  }

  /** The client's cases, each with its preparation progress for the case card (caseProgress). */
  static async list(workspace: ClientWorkspace, archived = false) {
    const [rows, label] = await Promise.all([ClientCaseRepo.list(workspace.id, archived ? "ARCHIVED" : "ACTIVE"), CaseAreaSvc.labeller(workspace.tenantCode)]);
    const ids = rows.map((row) => row.id);
    const [events, questions, missing, reviews, otherSide] = await Promise.all([
      CaseTimelineRepo.countByCase(ids),
      CaseQuestionsRepo.findMany(ids),
      MissingEvidenceRepo.topOpenForClient(ids),
      caseFilingReviews(ids),
      // #928: a case with nobody entered on the form still has an other side when its overview names one.
      ClientIntakeRepo.otherSideNames(rows.filter((row) => !row.parties.length).map((row) => row.id)),
    ]);
    return rows.map((original) => {
      const filingReview = reviews.get(original.id);
      const row = filingReview?.quarantine ? withheldCase(original) : original;
      return {
        ...toDto(row, label, workspace.tenantCode),
        /** The other side the overview names, for the case card when `others` is empty (#928). */
        otherSide: row.parties.length || filingReview?.quarantine ? [] : otherSide.get(row.id) ?? [],
        filingReview,
        progress: caseProgress({
          notes: row.notes,
          areaCount: CaseAreaSvc.clientPicks(row).length,
          place: row.jurisdiction || row.ukJurisdiction,
          documentCount: row.documents.length,
          eventCount: events.get(row.id) ?? 0,
          questions: questions.get(row.id) ?? null,
          topMissingEvidence: filingReview?.quarantine ? null : missing.get(row.id) ?? null,
        }),
      };
    });
  }

  static async get(workspace: ClientWorkspace, caseId: string) {
    const [row, label] = await Promise.all([ClientCaseSvc.load(workspace, caseId), CaseAreaSvc.labeller(workspace.tenantCode)]);
    return toDto(row, label, workspace.tenantCode);
  }

  /**
   * #159: the case's open evidence gaps (CaseMissingEvidence — "need a bank statement", "need the
   * termination letter"), client-safe (none of the lawyer's own triage fields: resolutionNote,
   * resolvedById, lawyerEditedAt), plus CW's pick of which one is most worth the client's next
   * upload. These are NOT CaseIntake.missing/IntakeGap — that's the separate #157 readiness
   * checklist (jurisdiction, other side, etc.); evidence-gaps.ts was wired to that one by mistake
   * before this route existed, since it was the only "missing" concept the client could reach.
   */
  static async missingEvidence(workspace: ClientWorkspace, userId: string, caseId: string) {
    await ClientCaseSvc.load(workspace, caseId);
    const rows = await MissingEvidenceRepo.list(caseId);
    const open = rows.filter((r) => r.status === "OPEN");
    const gaps = open.map((r) => ({
      id: r.id,
      label: r.label,
      detail: r.detail,
      severity: r.severity,
      suggestedSource: r.suggestedSource,
      filledByDocumentId: r.filledByDocumentId,
      filledAt: r.filledAt,
    }));
    // Nor one the client said they don't have (the evidence step's "I don't have this").
    const unfilled = open.filter((r) => !r.filledByDocumentId && !r.clientDismissedAt);
    const picked = await suggestNextEvidence(
      unfilled.map((r) => ({ id: r.id, label: r.label, detail: r.detail })),
      { userId, caseId },
    ).catch((err) => {
      logger.warn("Client missing evidence: suggest-next-evidence failed, continuing without it", { err, caseId });
      return null;
    });
    return { gaps, suggestion: picked };
  }

  /** Cases are free, and so is the AI chat in them: no credits, only the chat rate limit. */
  static async create(workspace: ClientWorkspace, userId: string, input: NewClientCase) {
    // The site's own list: a KR case takes KR's areas.
    const caseAreas = await CaseAreaSvc.forCase(input.areas, [], workspace.tenantCode);
    const region = (workspace.tenantCode === "UK" ? regionOf(input) : undefined) ?? { ukJurisdiction: null, outsideUk: false };
    // #928: a case placed in Glasgow is in Scotland, though the form left the part of the UK open.
    if (workspace.tenantCode === "UK" && !region.ukJurisdiction && input.where) region.ukJurisdiction = ukPlaceChipOf(input.where);
    const language = defaultCaseLanguage(workspace.tenantCode);
    // One who isn't listed any more never stops the case being made.
    const chosenLawyerId = input.chosenLawyerId && (await ClientCaseSvc.isListed(workspace, input.chosenLawyerId)) ? input.chosenLawyerId : null;
    const created = await CaseSvc.create(firmScope(workspace.id), userId, workspace.role, {
      caseName: input.title,
      caseAreas,
      clientCaseAreas: caseAreas,
      ukJurisdiction: region.ukJurisdiction ?? undefined,
      outsideUk: region.outsideUk,
      jurisdiction: input.where || undefined,
      clientSide: input.side ?? null,
      parties: (input.others ?? []).map((o) => ({ name: o.name, designation: o.role })),
      ...(input.notes ? { notes: input.notes } : {}),
      ...(chosenLawyerId ? { chosenLawyerId } : {}),
      ...(language ? { language } : {}),
    });
    if (input.notes?.trim()) await ClientCaseSvc.readFormNote(workspace, userId, created.id);
    // No Consultation pre-created here anymore — the intake pipeline has no thread/session
    // concept of its own (IntakeMessage keys straight to Case.id), so there is nothing for one to
    // back. See the 2026-10-28 intake-pipeline separation.
    return ClientCaseSvc.get(workspace, created.id);
  }

  /** Reads what the client wrote on the form, so the Overview and the Interview have it from the start.
   * Making a case needs no AI consent, so it's checked here; the case is made whatever happens. */
  private static async readFormNote(workspace: ClientWorkspace, userId: string, caseId: string) {
    try {
      if (!CLIENT_INTAKE_OPEN_TENANTS.has(workspace.tenantCode) || !(await ConsentSvc.mayRunAi(userId))) return;
      await ClientIntakeSvc.scheduleAuto(caseId, userId, "case-details");
    } catch (err) {
      logger.warn("Client intake: couldn't start reading the case form", { err, caseId });
    }
  }

  /** Whether the client could ask this lawyer: verified, on the client's own site. */
  private static async isListed(workspace: ClientWorkspace, lawyerId: string) {
    const lawyer = await LawyerProfileRepo.findVerifiedById(lawyerId);
    return lawyer?.country === workspace.tenantCode;
  }

  /** The client's choice of lawyer for the case, or null when they go another way. Nothing is sent to
   * the lawyer. 404 LAWYER_NOT_FOUND; 409 REQUEST_ALREADY_OPEN once a request is. */
  static async chooseLawyer(workspace: ClientWorkspace, caseId: string, lawyerId: string | null) {
    await ClientCaseSvc.load(workspace, caseId);
    if (lawyerId && !(await ClientCaseSvc.isListed(workspace, lawyerId))) throw new HttpError("That lawyer isn't listed.", 404, "LAWYER_NOT_FOUND");
    if (!(await ClientCaseRepo.setChosenLawyer(caseId, workspace.id, lawyerId))) {
      throw new HttpError("This case already has a lawyer request open.", 409, "REQUEST_ALREADY_OPEN");
    }
    return ClientCaseSvc.get(workspace, caseId);
  }

  /** The lawyer chosen before a story became this case. A story sent again keeps what the case has,
   * and nothing here stops the story: its case is already made. */
  static async keepChosenLawyer(workspace: ClientWorkspace, caseId: string, lawyerId: string) {
    try {
      if (await ClientCaseSvc.isListed(workspace, lawyerId)) await ClientCaseRepo.setChosenLawyer(caseId, workspace.id, lawyerId, { onlyIfNone: true });
    } catch (err) {
      logger.warn("Client case: couldn't keep the chosen lawyer", { err, caseId });
    }
  }

  /**
   * Changes a case's details. The lawyer-request brief rewrites itself when it next reads the case
   * (its fingerprint covers these fields), but the stored readiness check is keyed by the last AI
   * answer, so it's cleared here to be asked again. While a lawyer holds the request the problem,
   * the place and the people are fixed (409 CASE_LOCKED_BY_REQUEST), and a case's part of the UK
   * can't be cleared while any request is open, since a lawyer can't be asked for one without it.
   */
  static async update(
    workspace: ClientWorkspace,
    userId: string,
    caseId: string,
    input: ClientCaseChanges,
    /** refreshIntake false: the caller is an intake run itself (a story case's suggested details),
     * which saves its own up-to-date result, so a second run would only repeat it. */
    { refreshIntake = true, intakeTool = false }: { refreshIntake?: boolean; intakeTool?: boolean } = {},
  ) {
    const data = await ClientCaseSvc.prepareChanges(workspace, caseId, input);
    if (intakeTool && data.parties) data.intakeToolParties = true;
    await CaseSvc.update(caseId, firmScope(workspace.id), userId, data);
    await ClientCaseRepo.clearReadiness(caseId);
    if (refreshIntake) {
      void ClientIntakeSvc.scheduleAuto(caseId, userId, "case-details").catch((err) => logger.warn("Client intake: post-update schedule failed", { err, caseId }));
    }
    return ClientCaseSvc.get(workspace, caseId);
  }

  static async prepareChanges(workspace: ClientWorkspace, caseId: string, input: ClientCaseChanges, db?: Prisma.TransactionClient): Promise<CaseData> {
    const row = await ClientCaseSvc.load(workspace, caseId, db);
    const picked = CaseAreaSvc.clientPicks(row);
    const caseAreas = input.areas === undefined ? undefined : await CaseAreaSvc.forCase(input.areas, picked, workspace.tenantCode);
    // `outsideUk: false` on its own only clears "outside the UK"; on a case in the UK it changes nothing.
    let region = workspace.tenantCode === "UK" ? regionOf(input) : undefined;
    if (workspace.tenantCode === "UK" && !region && input.outsideUk === false && row.outsideUk) region = { ukJurisdiction: null, outsideUk: false };
    const live = await ClientRequestRepo.findLiveForCase(caseId, db);
    if (live) {
      const held = isHeld(live);
      // A request needs a UK jurisdiction to be matched, so it can't be taken away while one is open.
      const leavesUk = region !== undefined && region.ukJurisdiction === null && row.ukJurisdiction !== null;
      const changesFixed =
        (caseAreas !== undefined && !sameSet(caseAreas, picked)) ||
        (region !== undefined && region.ukJurisdiction !== row.ukJurisdiction) ||
        (input.others !== undefined && !samePeople(input.others, row.parties));
      if ((held && changesFixed) || leavesUk) {
        throw new HttpError(
          leavesUk && !held
            ? "Withdraw your lawyer request before clearing which part of the UK this case is in."
            : "A lawyer is working on your request, so the type of issue, the part of the UK and the people involved can't change now.",
          409,
          "CASE_LOCKED_BY_REQUEST",
          { status: live.status },
        );
      }
    }

    const data: CaseData = {};
    // An app that sends every field back sends the translated title it was shown: that isn't a new title.
    if (input.title !== undefined && !isShownTitle(row, input.title)) data.caseName = input.title;
    if (caseAreas !== undefined) {
      data.caseAreas = caseAreas;
      data.clientCaseAreas = caseAreas;
    }
    if (region) {
      data.ukJurisdiction = region.ukJurisdiction;
      data.outsideUk = region.outsideUk;
    }
    if (input.where !== undefined) data.jurisdiction = input.where || null;
    if (input.side !== undefined) data.clientSide = input.side;
    if (input.notes !== undefined) data.notes = input.notes || null;
    if (input.others !== undefined) data.parties = input.others.map((o) => ({ name: o.name, designation: o.role }));

    return data;
  }

  /** Sets the case aside. Out of the client's list, restorable. */
  static async archive(workspace: ClientWorkspace, userId: string, caseId: string) {
    await ClientCaseSvc.load(workspace, caseId);
    await ClientCaseSvc.stepAsideRequest(userId, caseId);
    await CaseSvc.archive(caseId, firmScope(workspace.id), userId);
  }

  static async unarchive(workspace: ClientWorkspace, userId: string, caseId: string) {
    const row = await ClientCaseRepo.findAnyById(caseId, workspace.id);
    if (!row) throw new HttpError("Case not found", 404);
    await CaseSvc.unarchive(caseId, firmScope(workspace.id), userId);
    return ClientCaseSvc.get(workspace, caseId);
  }

  /** Deletes the case: in 30 days, or `now`. Every tenant does the same (#902) — archiving is a way
   * to set a case aside, never a step the client has to take first, so Delete works on an active
   * case and an archived one alike. */
  static async remove(workspace: ClientWorkspace, userId: string, caseId: string, now = false) {
    return now ? ClientCaseDeletionSvc.deleteNow(workspace.id, userId, caseId) : ClientCaseDeletionSvc.schedule(workspace.id, userId, caseId);
  }

  /** Undo a failed creation before the client has been given the case. */
  static async rollbackCreatedCase(workspace: ClientWorkspace, userId: string, caseId: string) {
    const row = await ClientCaseRepo.findAnyById(caseId, workspace.id);
    if (!row) throw new HttpError("Case not found", 404);
    const lawyersToTell = await ClientCaseSvc.stepAsideRequest(userId, caseId, true);
    await CaseSvc.delete(caseId, firmScope(workspace.id), userId);
    // Only once the case is really gone: the lawyers are told it was deleted, so it must have been.
    if (lawyersToTell) {
      ClientRequestNotifySvc.tellCaseDeleted(lawyersToTell).catch((err) => logger.error("Client request: telling lawyers the case was deleted failed", { err, caseId }));
    }
  }

  /** Before the case goes away or is set aside: an open request nobody has committed to is withdrawn
   * (a lawyer holding it is told); one with a confirmed or engaged lawyer blocks it, because the
   * request, its fee and the lawyer's access all hang off the case. When the case is being deleted
   * (`deleting`), the lawyers to tell about it come back, since they can't be found once it's gone. */
  private static async stepAsideRequest(clientId: string, caseId: string, deleting = false) {
    const live = await ClientRequestRepo.findLiveForCase(caseId);
    if (!live) return null;
    if (LAWYER_COMMITTED.includes(live.status)) {
      throw new HttpError(
        "A lawyer is engaged on this case, or being confirmed. End the engagement first, then you can remove the case.",
        409,
        "CASE_HAS_ACTIVE_ENGAGEMENT",
        { requestId: live.id, status: live.status },
      );
    }
    if (deleting) return ClientRequestSvc.withdrawBeforeCaseDeleted(clientId, live.id);
    await ClientRequestSvc.withdraw(clientId, live.id);
    return null;
  }

  /** The chat, oldest first. `replying` is true while the AI is still answering the last message,
   * so the app shows it's typing until chat:done or chat:error arrives over the socket. Reads the
   * intake pipeline's own table (IntakeMessage) — never Message/Consultation. */
  static async listMessages(workspace: ClientWorkspace, userId: string, caseId: string, includeAccount = false) {
    // consultationOf used to do this ownership check as a side effect of resolving a
    // consultationId; IntakeChatSvc.listMessages needs no such resolution, so the check has to be
    // explicit here now.
    await ClientCaseSvc.load(workspace, caseId);
    return IntakeChatSvc.listMessages(workspace, userId, caseId, includeAccount);
  }

  /** Asks the AI. The answer is generated in the background, on the intake
   * pipeline's own queue (IntakeChatGenerationQueue — not ChatGenerationQueue/
   * ClientChatGenerationQueue, nothing shared with the lawyer side), shows up in listMessages, and
   * is announced to the client by the chat:done / chat:error socket events. `documentIds` are the
   * case's documents sent with it, each READY. `scope` is what the message is about
   * (utils/message-scope.ts); a document it names must be one of the case's, READY, like a file
   * sent with the message. */
  static async sendMessage(workspace: ClientWorkspace, userId: string, caseId: string, text: string, documentIds: string[] = [],
    scope?: MessageScope) {
    // The intake persona is the UK's: never let it answer a client of a site that has none yet.
    assertClientIntakeOpen(workspace.tenantCode);
    // Same ownership check consultationOf used to do as a side effect — explicit now that nothing
    // resolves a consultation here anymore.
    await ClientCaseSvc.load(workspace, caseId);
    const ids = [...new Set(documentIds)];
    const about = narrowingScope(scope);
    const checked = [...new Set([...ids, ...(about?.kind === "document" ? [about.documentId] : [])])];
    if (checked.length) await ClientCaseSvc.assertAttachable(workspace, caseId, checked);
    const attached = ids.length ? ids : undefined;
    return about
      ? IntakeChatSvc.enqueueIntakeGeneration(workspace, userId, caseId, text, attached, undefined, about)
      : IntakeChatSvc.enqueueIntakeGeneration(workspace, userId, caseId, text, attached);
  }

  /** Stops a pending Interview. Completed turns return their terminal state. */
  static async cancelMessage(workspace: ClientWorkspace, userId: string, caseId: string, messageId: string) {
    await ClientCaseSvc.load(workspace, caseId);
    return IntakeChatSvc.cancelIntakeGeneration(workspace, userId, caseId, messageId);
  }

  /** Deletes a message from the case's chat (a question together with its answer, or just an
   * answer). 409 TURN_IN_PROGRESS while its answer is still being written. */
  static async deleteMessage(workspace: ClientWorkspace, caseId: string, messageId: string) {
    await ClientCaseSvc.load(workspace, caseId);
    await IntakeChatSvc.deleteMessage(workspace, caseId, messageId);
  }

  /**
   * Whether the case has enough in it to suggest a lawyer, checked by Jev against the case details
   * and the chat (lawyer-readiness-jev.ts). Checked once per AI answer and stored on the case, so
   * reading it again costs nothing. Ready means every point is covered, the case is in the UK, and
   * it isn't personal injury. When Jev can't be reached the answer is "unavailable", never "ready".
   */
  static async lawyerReadiness(workspace: ClientWorkspace, userId: string, caseId: string): Promise<LawyerReadiness> {
    if (!isLawyerReadinessJevEnabled()) return { ...unchecked(null, workspace.tenantCode), enabled: false };
    const row = await ClientCaseSvc.load(workspace, caseId);
    const { messages } = await ClientCaseSvc.listMessages(workspace, userId, caseId);
    const latestAnswer = [...messages].reverse().find((m) => m.role === "ai");
    if (!latestAnswer) return unchecked(row.ukJurisdiction, workspace.tenantCode);

    // A client can correct a fact while the assistant is still composing its reply.
    const latestMessageId = messages.at(-1)!.id;
    const cached = row.lawyerReadiness as unknown as LawyerReadiness | null;
    // A check from before a case could have several areas (it has no caseAreas) is asked again, and
    // so is one from before outsideUk (#973) that called a not-known-yet case outside the UK.
    const staleOutsideUk = cached?.blockedBy === "OUTSIDE_UK" && !row.outsideUk;
    const stalePlace = workspace.tenantCode !== "UK" && cached?.criteria?.some(c => c.key === "place" && /\bUK\b/.test(c.label));
    if (cached?.basedOnMessageId === latestMessageId && Array.isArray(cached.caseAreas) && !staleOutsideUk && !stalePlace) return cached;

    // The case's own site's areas (a KR case's codes are KR's list).
    const [options, label] = await Promise.all([CaseAreaSvc.forJev(workspace.tenantCode), CaseAreaSvc.labeller(workspace.tenantCode)]);
    let assessment: ReadinessAssessment;
    try {
      assessment = await assessLawyerReadiness({
        tenantCode: workspace.tenantCode,
        caseDetails: {
          title: row.caseName,
          areas: label(CaseAreaSvc.clientPicks(row)).map((a) => a.name),
          ukJurisdiction: row.ukJurisdiction,
          where: row.jurisdiction,
          side: row.clientSide,
          otherParties: row.parties.map((p) => `${p.name} (${p.designation})`),
          notes: row.notes,
        },
        conversation: messages.map((m) => ({ from: m.role === "user" ? "client" : "ai", text: m.text })),
        caseAreas: options,
      });
    } catch (err) {
      if (!(err instanceof JevUnavailableError)) throw err;
      logger.warn("Lawyer readiness: Jev unavailable", { caseId, reason: err.reason });
      return unchecked(row.ukJurisdiction, workspace.tenantCode, true);
    }

    // The UK's rules: outside the UK, and personal injury (the UK bans referral fees on it), block a
    // UK case. A KR case has neither.
    const ukCase = workspace.tenantCode === "UK";
    const blockedBy: ReadinessBlock | null = !ukCase ? null : row.outsideUk ? "OUTSIDE_UK" : assessment.personalInjury.met ? "PERSONAL_INJURY" : null;
    // Not known yet isn't a block (apps from before #973 read any other blockedBy as personal
    // injury): "place" stays unmet until the case has a UK jurisdiction to match lawyers on, even when
    // the chat names a town, so the app keeps asking for it.
    const criteria = ukCase && regionUnknown(row) ? assessment.criteria.map((c) => (c.key === "place" ? { ...c, met: false } : c)) : assessment.criteria;
    const ready = !blockedBy && criteria.every((c) => c.met);
    const confidence = new Map(assessment.caseAreas.map((a) => [a.code, a.confidence]));
    const result: LawyerReadiness = {
      enabled: true,
      ready,
      criteria,
      caseAreas: label(assessment.caseAreas.map((a) => a.code)).map((a) => ({ ...a, confidence: confidence.get(a.code)! })),
      ukJurisdiction: row.ukJurisdiction,
      blockedBy,
      unavailable: false,
      checkedAt: new Date().toISOString(),
      basedOnMessageId: latestMessageId,
    };
    // Once the case is ready, Jev's areas are the ones matching uses, replacing the client's picks.
    // When Jev is sure of none, the client's stay.
    const settledAreas = ready && assessment.caseAreas.length ? assessment.caseAreas.map((a) => a.code) : undefined;
    await ClientCaseRepo.saveReadiness(caseId, result as unknown as Prisma.InputJsonValue, settledAreas);
    return result;
  }

  /** Step one of an upload: a URL the browser PUTs the file to, straight to S3. */
  static async presignDocument(workspace: ClientWorkspace, userId: string, caseId: string, file: { filename: string; contentType: string; fileSize?: number }) {
    await ClientCaseSvc.load(workspace, caseId);
    return DocumentSvc.presign(firmScope(workspace.id), userId, file.filename, file.contentType, caseId, undefined, file.fileSize);
  }

  /** Step one of a voice message: a URL the browser PUTs its recording to, straight to S3 — same
   * shape as presignDocument, but its own key namespace (voice-messages/, not a case Document)
   * since a recording is never listed/managed like an uploaded document. */
  static async presignVoiceMessage(workspace: ClientWorkspace, caseId: string, contentType: string, fileSize?: number) {
    await ClientCaseSvc.load(workspace, caseId);
    const key = `voice-messages/${caseId}/${randomUUID()}.webm`;
    const uploadUrl = await getPresignedUploadUrl(key, contentType, fileSize);
    return { uploadUrl, key };
  }

  /** Step two: the recording is already in S3 (presignVoiceMessage's key) — same queue path as
   * sendMessage, except the intake worker transcribes this turn before generating a reply (see
   * IntakeChatSvc.enqueueIntakeGeneration's audioKey param). */
  static async sendVoiceMessage(workspace: ClientWorkspace, userId: string, caseId: string, audioKey: string) {
    assertClientIntakeOpen(workspace.tenantCode);
    await ClientCaseSvc.load(workspace, caseId);
    if (!audioKey.startsWith(`voice-messages/${caseId}/`) || audioKey.includes("..")) throw new HttpError("Recording not found", 404);
    return IntakeChatSvc.enqueueIntakeGeneration(workspace, userId, caseId, "[Voice message — transcribing…]", undefined, audioKey);
  }

  /** Step two: records the uploaded file on the case. Extraction starts from here, and the AI uses
   * the document once it's READY. */
  static async addDocument(
    workspace: ClientWorkspace,
    userId: string,
    caseId: string,
    file: { key: string; name: string; contentType?: string; fileSize?: number; missingEvidenceId?: string; category?: string },
    draft?: EvidenceDraftFields,
  ) {
    await ClientCaseSvc.load(workspace, caseId);
    const { missingEvidenceId, category, ...fileFields } = file;
    const clientFolder = category ? { name: maskResidentNumbers(category.trim(), workspace.tenantCode), workspace, caseId } : undefined;
    const doc = await DocumentSvc.create(firmScope(workspace.id), userId, { ...fileFields, caseId }, draft, clientFolder);
    if (missingEvidenceId) {
      // #159: the client's explicit "this fills that gap" action. Silently ignored if the id
      // doesn't belong to this case (MissingEvidenceRepo.markFilledByDocument returns null then)
      // -- same as any other id a client could tamper with, never surfaced as an upload error.
      await MissingEvidenceRepo.markFilledByDocument(missingEvidenceId, caseId, doc.id).catch((err) => {
        logger.warn("Client add document: failed to link evidence to its gap", { err, caseId, documentId: doc.id, missingEvidenceId });
      });
    }
    // Eligible named engagements announce documents through explicit Send in the engagement
    // thread. The legacy event is still used by older workflows.
    const engaged = await ClientRequestRepo.findEngagedLawyerForCase(caseId);
    if (engaged && !usesExplicitEvidenceSharing(workspace.tenantCode, engaged)) {
      const event: EngagementDocumentAddedEvent = {
        requestId: engaged.requestId,
        caseId,
        documentId: doc.id,
        filename: doc.name,
        submittedBy: engaged.client,
        submittedAt: doc.createdAt.toISOString(),
      };
      emitToUser(engaged.lawyerId, CLIENT_HANDOFF_SOCKET_EVENTS.ENGAGEMENT_DOCUMENT_ADDED, event);
    }
    return toDocumentDto(doc, workspace.tenantCode);
  }

  /** Takes a document off the case for good, its file and timeline links with it. The overview
   * reads STALE from then on if the document was READY (its READY-set fingerprint changes). */
  static async removeDocument(workspace: ClientWorkspace, userId: string, caseId: string, documentId: string) {
    const doc = await ClientCaseSvc.loadDocument(workspace, caseId, documentId);
    await DocumentSvc.delete(doc.id, firmScope(workspace.id), userId);
    // The proof it was added for (the evidence step) is asked for again.
    await MissingEvidenceRepo.clearFilledByDocument(caseId, doc.id);
    const engaged = await ClientRequestRepo.findEngagedLawyerForCase(caseId);
    if (engaged && !usesExplicitEvidenceSharing(workspace.tenantCode, engaged)) {
      const event: EngagementDocumentRemovedEvent = { requestId: engaged.requestId, caseId, documentId: doc.id, filename: doc.name };
      emitToUser(engaged.lawyerId, CLIENT_HANDOFF_SOCKET_EVENTS.ENGAGEMENT_DOCUMENT_REMOVED, event);
    }
  }

  /** A link that opens the document in the browser, good for CLIENT_DOCUMENT_LINK_SECONDS. */
  static async documentUrl(workspace: ClientWorkspace, caseId: string, documentId: string) {
    const doc = await ClientCaseSvc.loadDocument(workspace, caseId, documentId);
    if (!doc.file?.s3Key?.trim() || doc.file.deletedAt || doc.file.fileStatus === "FOR_DELETION") {
      throw new HttpError("Document has no available original", 404, "DOCUMENT_ORIGINAL_UNAVAILABLE");
    }
    const url = documentFileUrl(doc.file.s3Key, doc.name, { id: doc.id, caseId }, CLIENT_DOCUMENT_LINK_SECONDS);
    return { url, expiresAt: new Date(Date.now() + CLIENT_DOCUMENT_LINK_SECONDS * 1000) };
  }

  /** A video's analysis status (VideoAnalysisSvc.statusForDocument); null status for any other file. */
  static async videoAnalysisStatus(workspace: ClientWorkspace, caseId: string, documentId: string) {
    const doc = await ClientCaseSvc.loadDocument(workspace, caseId, documentId);
    const { default: VideoAnalysisSvc } = await import("./video-analysis.service");
    return VideoAnalysisSvc.statusForDocument(doc.id);
  }

  /** Reads a document that couldn't be read again, now rather than at the next sweep. Only a FAILED
   * one: a PENDING one is already queued, and a READY one has nothing to retry. */
  static async retryDocument(workspace: ClientWorkspace, caseId: string, documentId: string) {
    const doc = await ClientCaseSvc.loadDocument(workspace, caseId, documentId);
    if (doc.ragStatus !== "FAILED") throw new HttpError("Only a document that couldn't be read can be tried again", 409, "NOT_FAILED");
    await DocumentRepo.updateRagStatus(doc.id, "PENDING");
    DocumentExtractionQueue.enqueue(doc.id);
    return toDocumentDto({ ...doc, ragStatus: "PENDING" }, workspace.tenantCode);
  }

  /** The case first (404 for another client's), then the document on it (404, never saying whose). */
  private static async loadDocument(workspace: ClientWorkspace, caseId: string, documentId: string) {
    await ClientCaseSvc.load(workspace, caseId);
    const doc = await DocumentRepo.findOneForCase(documentId, caseId, firmScope(workspace.id));
    if (!doc) throw new HttpError("Document not found", 404);
    return doc;
  }

  /** Every id must be an active document on this case (404 otherwise, never saying whose it is),
   * and READY, so the AI never answers before it has read what was sent (409, naming the rest). */
  private static async assertAttachable(workspace: ClientWorkspace, caseId: string, ids: string[]) {
    const docs = await DocumentRepo.findManyForCase(ids, caseId, firmScope(workspace.id));
    if (docs.length !== ids.length) throw new HttpError("Document not found", 404);
    const notReady = docs.filter((d) => d.ragStatus !== "READY");
    if (notReady.length) {
      throw new HttpError(notReadyMessage(notReady), 409, "DOCUMENTS_NOT_READY", {
        documents: notReady.map((d) => ({ id: d.id, name: d.name, status: d.ragStatus })),
      });
    }
  }

  /** The client's own case, or 404. Also used by GmailCaseImportSvc to check the case before
   * reading Gmail. */
  static async load(workspace: ClientWorkspace, caseId: string, db?: Prisma.TransactionClient) {
    const row = await ClientCaseRepo.findById(caseId, workspace.id, db);
    if (!row) throw new HttpError("Case not found", 404);
    const review = (await caseFilingReviews([caseId], db)).get(caseId);
    return review?.quarantine ? withheldCase(row) : row;
  }
}

function withheldCase(row: ClientCaseRow): ClientCaseRow {
  return { ...row, caseName: "Filing review required", notes: null, jurisdiction: null, ukJurisdiction: null,
    clientSide: null, parties: [], documents: [], lawyerReadiness: null };
}

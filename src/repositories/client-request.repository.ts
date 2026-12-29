import { openField, sealField } from "../utils/field-crypto";
import { CLIENT_REQUEST_DIRECT_WINDOW_MS } from "../constants/client-request.constants";
import { isKrConsultationVersion, KR_SCOPED_CONSENT, KR_CONSULTATION_VERSIONS, krSharingVersion } from "../markets/kr/consultation";
import HttpError from "../utils/http-error";
import { ClaimOutcome, ClientRequestStatus, PassReason, Prisma, type CompletionConfirmedBy, type LawyerExit } from "@prisma/client";
import prisma from "../lib/prisma";
import ClientCaseRepo from "./client-case.repository";
import { shownStatus } from "../utils/client-request-status";
import { PRACTICE_AREAS_INCLUDE } from "./practice-area.repository";
import { closeOpenQuotations } from "./quotation.repository";
import { withDocumentRevisions } from "./client-intake.repository";

/** A request is open until it's closed, expired or withdrawn; a case has at most one open. */
export const CLOSED_REQUEST_STATUSES: ClientRequestStatus[] = ["CLOSED", "EXPIRED", "WITHDRAWN"];

/** How long a routed request stays open to lawyers joining it before EXPIRED (#510) acts on it. */
export const ROUTING_WINDOW_MS = 48 * 60 * 60 * 1000;

/** A routed request has run out when its window is over with no lawyer on it (the 24h of the lawyer
 * the client named, or the 48h of one from before requests went to one lawyer only), or when the
 * client hasn't picked a quote by its pick-by date (several lawyers, phase 5). A request limited to
 * the lawyer the client named no longer goes wider: it expires, and the client asks another lawyer. */
function expiredWhere(now: Date): Prisma.ClientRequestWhereInput {
  return {
    status: "ROUTED",
    OR: [{ routingExpiresAt: { lte: now }, claims: { none: { outcome: null } } }, { pickByAt: { lte: now } }],
  };
}

/** A request limited to the client's named lawyer that nobody is on: what endDirect acts on. */
function directWhere(): Prisma.ClientRequestWhereInput {
  return { status: "ROUTED", requestedOnly: true, consentVersion: { notIn: KR_CONSULTATION_VERSIONS }, claims: { none: { outcome: null } } };
}

/** How a claim ends without an engagement: these show in the lawyer's history straight away. */
const ENDED_OUTCOMES: ClaimOutcome[] = ["RELEASED", "LAPSED", "DECLINED", "REASSIGNED", "WITHDRAWN", "NOT_CHOSEN"];

/** What the lawyer app reads of a request (#511): the case's practice area and jurisdiction for
 * matching, and every claim on it, newest first, with the claiming lawyer's name. */
const FOR_LAWYER = {
  sharingConsents: { select: { purpose: true, version: true, lawyerId: true } },
  case: { select: { caseName: true, caseAreas: true, ukJurisdiction: true, organizationId: true, organization: { select: { name: true } } } },
  // The client's site is the request's: who it's for, and the currency it's quoted in.
  client: { select: { id: true, name: true, username: true, tenant: { select: { code: true } } } },
  claims: { orderBy: { claimedAt: "desc" }, include: { lawyer: { select: { id: true, name: true } }, quotation: true } },
  // The per-case fee (#513), from CONFIRMED, on requests accepted before quotation payments.
  charges: { where: { kind: "PER_CASE_FEE" } },
} satisfies Prisma.ClientRequestInclude;

/** What the client app reads of a request (#512; several lawyers in phase 5): every lawyer on it now
 * (an open claim, quoted or not) or engaged on it, oldest first, with what the client may see of the
 * lawyer and their firm. */
const FOR_CLIENT = {
  sharingConsents: { select: { purpose: true, version: true, lawyerId: true } },
  claims: {
    where: { OR: [{ outcome: null }, { outcome: "ENGAGED" }] },
    orderBy: { claimedAt: "asc" },
    include: {
      lawyer: {
        select: {
          id: true,
          name: true,
          avatar: { select: { s3Key: true } },
          clientRequestProfile: { include: { ukRegistration: true, krRegistration: true, ...PRACTICE_AREAS_INCLUDE } },
        },
      },
      organization: { select: { name: true, isPersonal: true } },
      quotation: true,
    },
  },
  feedback: true,
  // The lawyer the client asked for by name, if they did.
  requestedLawyer: { select: { id: true, name: true } },
} satisfies Prisma.ClientRequestInclude;

export type ClientRequestForClient = Prisma.ClientRequestGetPayload<{ include: typeof FOR_CLIENT }>;

export default class ClientRequestRepo {
  /** `requestedLawyerId`: the lawyer the client asked for by name; only they are offered it at first.
   * `excludedLawyerIds`: lawyers never offered it (those who stopped acting on the case before, #972). */
  static async create(data: {
    caseId: string;
    clientId: string;
    note: string;
    consentVersion: string;
    consentAcceptedAt: Date;
    requestedLawyerId?: string | null;
    excludedLawyerIds?: string[];
    brief?: Prisma.InputJsonValue;
    briefGeneratedAt?: Date;
    conflictNames?: string[];
    sharingConsents?: Prisma.KrRequestConsentUncheckedCreateNestedManyWithoutRequestInput;
  }, freeze?: (tx: Prisma.TransactionClient) => Promise<{summary:string;caseAreas:string[];stored:string}>) {
    return prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{id: string}[]>`SELECT id FROM "Case" WHERE id = ${data.caseId} AND "clientPurgeAt" IS NULL FOR UPDATE`;
      if (!rows.length) throw new HttpError("Case not found", 404);
      const snapshot = freeze ? await freeze(tx) : null;
      await ClientCaseRepo.clearChosenLawyer(data.caseId, tx);
      const scoped = snapshot ? { disclosure:snapshot.stored, briefGeneratedAt:new Date(), brief: { summary:snapshot.summary, caseAreas:snapshot.caseAreas, ukJurisdiction:null, urgency:"ROUTINE", knownDeadline:null, clientNote:"", generatedAt:new Date().toISOString(), intake:null } } : {};
      if (isKrConsultationVersion(data.consentVersion)) {
        if (await ClientRequestRepo.findOpenForCase(data.caseId, tx)) throw new HttpError("이미 진행 중인 요청이 있습니다.", 409, "REQUEST_ALREADY_OPEN");
        const routedAt = new Date();
        const conflictNames = data.conflictNames?.map((name) => sealField(name, "ClientRequest.conflictNames", true));
        return tx.clientRequest.create({ data: { ...data, ...scoped, conflictNames, requestedOnly: true, status: "ROUTED", routedAt,
          routingExpiresAt: new Date(routedAt.getTime() + CLIENT_REQUEST_DIRECT_WINDOW_MS) } });
      }
      return tx.clientRequest.create({ data: { ...data, ...scoped, requestedOnly: !!data.requestedLawyerId } });
    });
  }

  /** The case's open request with its status, for deciding what a change to the case may do. */
  /** The case's open request, with how many lawyers are on it now (open claims). */
  static async findLiveForCase(caseId: string, db: Prisma.TransactionClient = prisma) {
    const live = await db.clientRequest.findFirst({
      where: { caseId, status: { notIn: CLOSED_REQUEST_STATUSES } },
      select: { id: true, status: true, _count: { select: { claims: { where: { outcome: null } } } } },
    });
    return live ? { id: live.id, status: live.status, lawyersOn: live._count.claims } : null;
  }

  /** The case's open request (anything not closed, expired or withdrawn — REQUESTED through
   * ENGAGED): the "at most one open request per case" check ClientRequestSvc's
   * REQUEST_ALREADY_OPEN and CaseLawyerInviteSvc's invite/redeem guards are both built on. `tx`:
   * pass a transaction client to read this inside a caller's own transaction (e.g.
   * CaseLawyerInviteSvc.redeem's recheck after locking the case row). */
  static async findOpenForCase(caseId: string, tx?: Prisma.TransactionClient) {
    const db = tx ?? prisma;
    return db.clientRequest.findFirst({ where: { caseId, status: { notIn: CLOSED_REQUEST_STATUSES } }, select: { id: true, status: true } });
  }

  /** Records the engaged lawyer's finished workspace copy (#514), once CaseCopyQueue makes one. */
  static async setCopyCaseId(id: string, copyCaseId: string) {
    await prisma.clientRequest.update({ where: { id }, data: { copyCaseId } });
  }

  /** The lawyer with live, read-only access to this case right now, and who to credit a new
   * document to (#514) — null when nobody's engaged on it. `tx`: pass a transaction client to
   * read this inside a caller's own transaction (e.g. CaseLawyerInviteSvc.redeem's recheck after
   * locking the case row, so a race can't slip an ENGAGED request past this check).
   * `excludeRequestId`: leave the caller's own request out of the search — a caller rechecking for
   * a *different* ENGAGED request on the case (e.g. the marketplace path's own seedLawyerCase,
   * Task 10) must not have its answer depend on which of two ENGAGED rows Postgres happens to
   * return first; without this, a genuine second ENGAGED request could be missed whenever the
   * caller's own row sorts first. */
  static async findEngagedLawyerForCase(caseId: string, tx?: Prisma.TransactionClient, excludeRequestId?: string) {
    const db = tx ?? prisma;
    const request = await db.clientRequest.findFirst({
      where: { caseId, status: "ENGAGED", ...(excludeRequestId ? { id: { not: excludeRequestId } } : {}) },
      select: {
        id: true,
        consentVersion: true,
        disclosure: true,
        requestedLawyerId: true,
        client: { select: { id: true, name: true, username: true } },
        // The engaged lawyer's claim: confirming ends it ENGAGED (OrganizationChargeRepo.settle).
        claims: { where: { outcome: "ENGAGED" }, select: { lawyerId: true } },
      },
    });
    const lawyerId = request?.claims[0]?.lawyerId;
    if (!request || !lawyerId) return null;
    return {
      requestId: request.id,
      lawyerId,
      client: { id: request.client.id, name: request.client.name || request.client.username },
      consentVersion: request.consentVersion,
      selectiveDisclosure: request.disclosure !== null,
      requestedLawyerId: request.requestedLawyerId,
    };
  }

  /** The engagement a lawyer's workspace copy belongs to (#515), with who to tell about its AI
   * budget — null for a case that isn't one, or whose engagement has no assigned lawyer any more
   * (closed and reassigned have both kept the same claim's outcome, so this still resolves after
   * close; a withdrawn or expired request was never engaged, so it was never copied). Legacy only:
   * "copy to my workspace" is retired (ClientRequestLawyerSvc.copy), so no new copyCaseId is ever
   * written; kept so a copy made before then stays metered (EngagementAiBudgetSvc). */
  static async findByCopyCaseId(caseId: string) {
    const request = await prisma.clientRequest.findFirst({
      where: { copyCaseId: caseId },
      select: { id: true, copyCaseId: true, claims: { where: { outcome: "ENGAGED" }, select: { lawyerId: true } } },
    });
    if (!request) return null;
    return { id: request.id, copyCaseId: request.copyCaseId!, lawyerId: request.claims[0]?.lawyerId ?? null };
  }

  /** The engagement a lawyer's own seeded Case belongs to (ClientRequestClaim.lawyerCaseId, written by
   * CaseLawyerInviteSvc.redeem and the marketplace paths' seedLawyerCase): what its AI budget is
   * metered against (#515). Same shape as findByCopyCaseId, which it replaces for every engagement
   * made since auto-seeding. `lawyerId` is null once the claim is no longer the engaged one; a close
   * keeps the claim's ENGAGED outcome, so this still resolves after close. */
  static async findByLawyerCaseId(caseId: string) {
    const claim = await prisma.clientRequestClaim.findFirst({ where: { lawyerCaseId: caseId }, select: { requestId: true, lawyerId: true, outcome: true } });
    if (!claim) return null;
    return { id: claim.requestId, lawyerCaseId: caseId, lawyerId: claim.outcome === "ENGAGED" ? claim.lawyerId : null };
  }

  /** Only the client's own. */
  static async findForClient(id: string, clientId: string) {
    return prisma.clientRequest.findFirst({ where: { id, clientId }, include: FOR_CLIENT });
  }

  static async listForClient(clientId: string, caseId: string | undefined, page: number, limit: number) {
    const where = { clientId, ...(caseId ? { caseId } : {}) };
    const [total, data] = await prisma.$transaction([
      prisma.clientRequest.count({ where }),
      prisma.clientRequest.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * limit, take: limit, include: FOR_CLIENT }),
    ]);
    return { total, data };
  }

  /** The client takes the request back (#507): WITHDRAWN if it's still in one of `from`, ending every
   * open claim with it (#511; several lawyers in phase 5). `heldBy`: the lawyers whose claims ended. */
  static async withdraw(id: string, from: ClientRequestStatus[], now: Date = new Date()): Promise<{ moved: boolean; heldBy: string[] }> {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.clientRequest.updateMany({ where: { id, status: { in: from } }, data: { status: "WITHDRAWN", withdrawnAt: now } });
      if (count !== 1) return { moved: false, heldBy: [] };
      const open = await tx.clientRequestClaim.findMany({ where: { requestId: id, outcome: null }, select: { lawyerId: true } });
      await tx.clientRequestClaim.updateMany({ where: { requestId: id, outcome: null }, data: { outcome: "WITHDRAWN", endedAt: now } });
      await closeOpenQuotations(tx, { requestId: id }, "WITHDRAWN", now);
      return { moved: true, heldBy: open.map((c) => c.lawyerId) };
    });
  }

  /** Moves the request on only if it's still in one of `from`, so two changes can't both win. */
  static async transition(id: string, from: ClientRequestStatus[], data: { status: ClientRequestStatus; withdrawnAt?: Date }) {
    const { count } = await prisma.clientRequest.updateMany({ where: { id, status: { in: from } }, data });
    return count === 1;
  }

  /**
   * Either side ending the engagement (#519): ENGAGED -> CLOSED, once, in one transaction with what
   * the close does to the lawyer's earning. With `exit` (the lawyer can't continue, #972): the Lawyer
   * Exit is recorded and the earning is held (no availableAt) until it's settled, even one that had a
   * date. Otherwise, with `holdUntil`: the earning's hold starts now and ends then; an earning that
   * already has a date keeps it. With `completion`: the lawyer's "the work is finished" being confirmed
   * (by the client, or AUTO when nobody answered in time), only while that same ask (`requestedAt`) is
   * still open: one the client answered, or a newer one, isn't closed by an older read. True
   * when this call moved it; false when it had already closed, expired or moved on some other way.
   */
  static async close(
    id: string,
    closedBy: "LAWYER" | "CLIENT",
    now: Date = new Date(),
    opts: { exit?: Omit<Prisma.LawyerExitUncheckedCreateInput, "requestId">; holdUntil?: Date; completion?: { by: CompletionConfirmedBy; requestedAt: Date } } = {},
  ): Promise<{ closed: false } | { closed: true; exit: LawyerExit | null }> {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.clientRequest.updateMany({
        where: { id, status: "ENGAGED", ...(opts.completion ? { completionRequestedAt: opts.completion.requestedAt } : {}) },
        data: { status: "CLOSED", closedAt: now, closedBy, ...(opts.completion ? { completionConfirmedBy: opts.completion.by } : {}) },
      });
      if (count !== 1) return { closed: false as const };
      if (opts.exit) {
        const exit = await tx.lawyerExit.create({ data: { ...opts.exit, requestId: id, ...(opts.exit.status === "SETTLED" ? { settledAt: now } : {}) } });
        if (exit.status !== "SETTLED") await tx.earning.updateMany({ where: { requestId: id, status: "PENDING" }, data: { availableAt: null } });
        return { closed: true as const, exit };
      }
      if (opts.holdUntil) await tx.earning.updateMany({ where: { requestId: id, status: "PENDING", availableAt: null }, data: { availableAt: opts.holdUntil } });
      return { closed: true as const, exit: null };
    });
  }

  /** The lawyer says the work is finished: the ask the client confirms, while ENGAGED with none open.
   * A new ask clears the client's last "not finished yet". True when this call made it. */
  static async requestCompletion(id: string, note: string | null, now: Date): Promise<boolean> {
    const { count } = await prisma.clientRequest.updateMany({
      where: { id, status: "ENGAGED", completionRequestedAt: null },
      data: { completionRequestedAt: now, completionNote: note, completionDeclinedAt: null, completionDeclineReason: null },
    });
    return count === 1;
  }

  /** The client says the work isn't finished: the open ask is cleared, and when and why are kept for
   * the lawyer. True when this call cleared it. */
  static async declineCompletion(id: string, reason: string, now: Date): Promise<boolean> {
    const { count } = await prisma.clientRequest.updateMany({
      where: { id, status: "ENGAGED", completionRequestedAt: { not: null } },
      data: { completionRequestedAt: null, completionNote: null, completionDeclinedAt: now, completionDeclineReason: reason },
    });
    return count === 1;
  }

  /** Engagements whose "the work is finished" was asked on or before `askedBy` and nobody answered. */
  static async findCompletionDue(askedBy: Date) {
    return prisma.clientRequest.findMany({
      where: { status: "ENGAGED", completionRequestedAt: { not: null, lte: askedBy } },
      select: { id: true },
      orderBy: { completionRequestedAt: "asc" },
      take: 100,
    });
  }

  /** The client's rating of the lawyer, once the engagement is CLOSED. Null when already given:
   * EngagementFeedback.requestId is unique, so a second attempt would otherwise throw. */
  static async createFeedback(requestId: string, rating: number, comment: string | null) {
    try {
      return await prisma.engagementFeedback.create({ data: { requestId, rating, comment } });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return null;
      throw err;
    }
  }

  /** Everything the brief is written from (#508): the case, its parties and documents (names only,
   * so they can be taken out), the chat's consultation, and the client's name. */
  static async findForBrief(id: string) {
    const row = await prisma.clientRequest.findUnique({
      where: { id },
      include: {
        client: { select: { name: true, username: true, tenant: { select: { code: true } } } },
        case: {
          select: {
            caseName: true,
            caseAreas: true,
            clientCaseAreas: true,
            ukJurisdiction: true,
            jurisdiction: true,
            clientSide: true,
            parties: { select: { name: true, designation: true, intakeToolDraft: true }, orderBy: { id: "asc" } },
            documents: { where: { status: "ACTIVE" }, select: { id: true, name: true, ragStatus: true, extractionRevision: true },
              orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
          },
        },
        // Whether any lawyer is on it now: their brief, and any quote they sent, rest on it.
        claims: { where: { outcome: null }, select: { id: true }, take: 1 },
      },
    });
    if (row) row.case.documents = await withDocumentRevisions(row.case.documents);
    return row;
  }

  /** The status the client sees now (shownStatus): for the client-request:updated sent when one
   * lawyer leaves a request others may still be on. Null when there's no such request. */
  static async shownStatus(id: string): Promise<ClientRequestStatus | null> {
    const request = await prisma.clientRequest.findUnique({ where: { id }, select: { status: true, claims: { where: { outcome: null }, select: { outcome: true, quotedAt: true } } } });
    return request ? shownStatus(request.status, request.claims) : null;
  }

  /** Open requests still with no brief for their lawyer (#1054): the background run failed or never
   * finished, and nothing a lawyer can do starts it again, since they can't see the request. Only
   * ones untouched since `staleBefore` (a failed try updates the row), oldest first, a few at a time.
   * KR requests get their brief when they're made. */
  static async findBriefless(staleBefore: Date, now: Date, take = 20) {
    return prisma.clientRequest.findMany({
      where: {
        status: "ROUTED",
        routingExpiresAt: { gt: now },
        briefGeneratedAt: null,
        updatedAt: { lt: staleBefore },
        consentVersion: { notIn: KR_CONSULTATION_VERSIONS },
      },
      select: { id: true, routedAt: true, createdAt: true },
      orderBy: [{ routedAt: "asc" }, { id: "asc" }],
      take,
    });
  }

  static async saveBrief(id: string, data: { brief: Prisma.InputJsonValue; briefFingerprint: string; briefGeneratedAt: Date } | { briefError: string }) {
    await prisma.clientRequest.update({ where: { id }, data: "briefError" in data ? data : { ...data, briefError: null } });
  }


  /** REQUESTED -> ROUTED, right after create() — nothing else touches a brand new request at the
   * same instant, so this doesn't need transition()'s guard. Open for `windowMs`: 48h, or the named
   * lawyer's 24h. */
  static async route(id: string, windowMs: number = ROUTING_WINDOW_MS) {
    return prisma.clientRequest.update({
      where: { id },
      data: { status: "ROUTED", routedAt: new Date(), routingExpiresAt: new Date(Date.now() + windowMs) },
    });
  }

  /** The case's practice area and jurisdiction, who's already excluded, and whether it's still
   * limited to the lawyer the client named (#509's matching). */
  static async findForMatching(id: string) {
    return prisma.clientRequest.findUnique({
      where: { id },
      select: {
        excludedLawyerIds: true,
        requestedOnly: true,
        requestedLawyerId: true,
        case: { select: { caseAreas: true, ukJurisdiction: true } },
        // The request's site: its client's.
        client: { select: { tenant: { select: { code: true } } } },
      },
    });
  }

  /** The lawyer the client named passed on the request: its window is over now, so the sweep expires
   * it (ClientRequestNotifySvc.expireDue) and the client can ask another lawyer. Only while it's still
   * limited and nobody is on it. True when this call ended it. */
  static async endDirect(id: string, now: Date): Promise<boolean> {
    const { count } = await prisma.clientRequest.updateMany({ where: { id, ...directWhere() }, data: { routingExpiresAt: now, pickByAt: null } });
    return count === 1;
  }

  static async endKrDirect(id: string, lawyerId: string) {
    return prisma.clientRequest.updateMany({
      where: { id, consentVersion: { in: KR_CONSULTATION_VERSIONS }, requestedLawyerId: lawyerId, status: "ROUTED", claims: { none: { outcome: null } } },
      data: { status: "EXPIRED", routingExpiresAt: new Date() },
    });
  }

  static async findForLawyer(id: string) {
    return prisma.clientRequest.findUnique({ where: { id }, include: FOR_LAWYER });
  }

  /** The inbox's candidates (#511): routed, inside the 48h, with a brief to read, not excluded
   * for this lawyer, from a client on the lawyer's own site (`country`), and in the case areas their
   * practice areas map to (caseAreasOf) and, on the UK, their jurisdictions. Newest routing first.
   * ClientRequestMatchingSvc.matches has the final say. */
  static async listRoutedFor(lawyerId: string, country: string, now: Date) {
    return prisma.clientRequest.findMany({
      where: {
        status: "ROUTED",
        routingExpiresAt: { gt: now },
        briefGeneratedAt: { not: null },
        NOT: { excludedLawyerIds: { has: lawyerId } },
        // Requests go to one lawyer, the one the client named: only theirs. Not narrowed by the
        // lawyer's practice areas: they were checked when the client sent it (#1054).
        requestedOnly: true,
        requestedLawyerId: lawyerId,
        // The request's site: its client's. A client from before sites has none and is a UK client.
        client: country === "UK" ? { OR: [{ tenant: { code: "UK" } }, { tenantId: null }] } : { tenant: { code: country } },
      },
      orderBy: [{ routedAt: "desc" }, { id: "asc" }],
      include: FOR_LAWYER,
    });
  }

  /** mine: requests the lawyer holds (an open claim) or is engaged on. history: the ones they held
   * that ended, including an engagement once it's closed. Most recently changed first. */
  static async listHeldBy(lawyerId: string, view: "mine" | "history", page: number, limit: number, organizationId?:string|null) {
    const engaged = { claims: { some: { lawyerId, outcome: "ENGAGED" as const } } };
    const where: Prisma.ClientRequestWhereInput =
      view === "mine"
        ? { OR: [{ claims: { some: { lawyerId, outcome: null } } }, { status: "ENGAGED", ...engaged }] }
        : { OR: [{ claims: { some: { lawyerId, outcome: { in: ENDED_OUTCOMES } } } }, { status: { not: "ENGAGED" }, ...engaged }] };
    if (organizationId !== undefined) where.AND = [{ OR: [
      {consentVersion:{not:KR_SCOPED_CONSENT}},
      {requestedLawyerId:lawyerId,claims:{some:{lawyerId,organizationId}}},
    ]}];
    const [total, data] = await prisma.$transaction([
      prisma.clientRequest.count({ where }),
      prisma.clientRequest.findMany({ where, orderBy: [{ updatedAt: "desc" }, { id: "asc" }], skip: (page - 1) * limit, take: limit, include: FOR_LAWYER }),
    ]);
    return { total, data };
  }

  /** Takes the right to announce a request to its lawyers (#510): true for exactly one caller, and
   * only while it's routed with a brief to read and nobody has been told yet. Taken before
   * anything is sent, so two runs can't both send. */
  static async claimAnnouncement(id: string, now: Date): Promise<boolean> {
    const { count } = await prisma.clientRequest.updateMany({
      where: { id, status: "ROUTED", announcedAt: null, briefGeneratedAt: { not: null } },
      data: { announcedAt: now },
    });
    return count === 1;
  }

  /** Routed requests with a brief that nobody has been told about yet, still inside their 48h: the
   * brief landed before routing or a send failed. Only requests sent to a lawyer by name: one from
   * before direct-only that a claim ended put back in the pool has no inbox to open it from, so
   * announcing it would be a dead-end email. */
  static async findUnannounced(now: Date) {
    return prisma.clientRequest.findMany({
      where: { status: "ROUTED", requestedOnly: true, announcedAt: null, briefGeneratedAt: { not: null }, routingExpiresAt: { gt: now } },
      select: { id: true },
      orderBy: { routedAt: "asc" },
    });
  }

  /** What the announcement says: the brief's urgency, the case's area and part of the UK, and when
   * the routing window closes. */
  static async findForAnnouncement(id: string) {
    return prisma.clientRequest.findUnique({
      where: { id },
      select: {
        id: true,
        consentVersion: true,
        brief: true,
        routingExpiresAt: true,
        requestedOnly: true,
        case: { select: { caseAreas: true, ukJurisdiction: true } },
        client: { select: { tenant: { select: { code: true } } } },
      },
    });
  }

  /** Routed requests that have run out (expiredWhere), with what the client and ops are told. */
  static async findExpired(now: Date) {
    return prisma.clientRequest.findMany({
      where: expiredWhere(now),
      select: {
        id: true,
        caseId: true,
        clientId: true,
        consentVersion: true,
        routedAt: true,
        pickByAt: true,
        requestedOnly: true,
        case: { select: { caseAreas: true, ukJurisdiction: true } },
        client: { select: { email: true, tenant: { select: { code: true } } } },
      },
      orderBy: { routingExpiresAt: "asc" },
    });
  }

  /** ROUTED -> EXPIRED, only if it has still run out (expiredWhere): a lawyer who joined or a pick
   * that got in first wins. Any claim still open ends NOT_CHOSEN with it: those lawyers are returned,
   * to be told, or null when it didn't expire. */
  static async expire(id: string, now: Date): Promise<string[] | null> {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.clientRequest.updateMany({ where: { id, ...expiredWhere(now) }, data: { status: "EXPIRED" } });
      if (count !== 1) return null;
      const open = await tx.clientRequestClaim.findMany({ where: { requestId: id, outcome: null }, select: { lawyerId: true } });
      await tx.clientRequestClaim.updateMany({ where: { requestId: id, outcome: null }, data: { outcome: "NOT_CHOSEN", endedAt: now } });
      await closeOpenQuotations(tx, { requestId: id }, "EXPIRED", now);
      return open.map((c) => c.lawyerId);
    });
  }

  /** The names behind the anonymised brief, for the claiming lawyer's conflict check (#512): the
   * client, and the case's other parties as the client entered them. */
  static async recordApprovalConsents(clientId: string, id: string, lawyerId: string, receipts: {purpose: string; version: string}[]) {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "ClientRequest" WHERE id = ${id} AND "clientId" = ${clientId} FOR UPDATE`);
      const request = await tx.clientRequest.findFirst({ where: { id, clientId, requestedLawyerId: lawyerId, consentVersion: { in: KR_CONSULTATION_VERSIONS, not: KR_SCOPED_CONSENT }, status: "ROUTED", claims: { some: { lawyerId, outcome: null, expiresAt: { gt: new Date() } } } }, select: { id: true, disclosure: true } });
      if (!request) throw new HttpError("상담 요청을 확인하세요.", 409, "INVALID_REQUEST_STATUS");
      if (receipts.some(r => r.version !== krSharingVersion(!!request.disclosure))) throw new HttpError("Review the current consent before approval.", 409, "CONSENT_VERSION_STALE");
      await tx.krRequestConsent.createMany({ data: receipts.map((r) => ({ ...r, requestId: id, lawyerId })), skipDuplicates: true });
    });
  }

  static async consentedConflictNames(id: string, lawyerId: string, version: string) {
    const row = await prisma.clientRequest.findFirst({ where: { id, requestedLawyerId: lawyerId, sharingConsents: { some: { lawyerId, purpose: "CONFLICT_NAMES", version } } }, select: { conflictNames: true } });
    if (!row) return null;
    return { conflictNames: row.conflictNames.map((value) => {
      const name = openField(value, "ClientRequest.conflictNames");
      if (name === null) throw new HttpError("이름을 확인할 수 없습니다.", 503);
      return name;
    }) };
  }

  static async findParties(id: string) {
    return prisma.clientRequest.findUnique({
      where: { id },
      select: {
        caseId: true,
        client: { select: { name: true, username: true } },
        case: { select: { parties: { where: filedPartyWhere, select: { name: true, designation: true }, orderBy: { id: "asc" } } } },
      },
    });
  }

  /** The engaged lawyer's full intake package (ADR 0018, #514-adjacent): everything FOR_LAWYER
   * leaves out because it's party/client-identifying — the case's own fields, the client's note,
   * and the case's documents. Its own query, like findForBrief/findParties, rather than widening
   * FOR_LAWYER (read by every lawyer before they've engaged, and by the inbox list). */
  static async findForIntakePackage(id: string, includeClientDocuments = true) {
    return prisma.clientRequest.findUnique({
      where: { id },
      select: {
        caseId: true,
        note: true,
        case: {
          select: {
            caseName: true,
            caseAreas: true,
            ukJurisdiction: true,
            jurisdiction: true,
            clientSide: true,
            parties: { where: filedPartyWhere, select: { name: true, designation: true }, orderBy: { id: "asc" } },
            // #193: a document that couldn't be read never reaches the lawyer.
            documents: {
              where: { status: "ACTIVE", ragStatus: { not: "FAILED" }, ...(!includeClientDocuments && { id: { in: [] } }) },
              select: { id: true, name: true, ragStatus: true, category: true, clientNote: true, clientNoteBy: true, noteDisposition: true, evidenceQuestion: true, file: { select: { s3Key: true, fileUrl: true, filename: true } } },
              orderBy: { createdAt: "asc" },
            },
            consultations: { where: { status: "ACTIVE" }, select: { id: true }, orderBy: { createdAt: "asc" }, take: 1 },
          },
        },
      },
    });
  }

  /** Stops one lawyer seeing a request again (a pass, #511). Status untouched. `said` is the reason
   * and note they gave: kept with the exclusion, and only when this call is the one that excluded
   * them, so a second pass can't add or change it. */
  static async exclude(id: string, lawyerId: string, said?: { reason: PassReason | null; note: string | null }) {
    await prisma.$transaction(async (tx) => {
      const { count } = await tx.clientRequest.updateMany({
        where: { id, NOT: { excludedLawyerIds: { has: lawyerId } } },
        data: { excludedLawyerIds: { push: lawyerId } },
      });
      if (count && said) await tx.clientRequestPass.createMany({ data: [{ requestId: id, lawyerId, ...said }], skipDuplicates: true });
    });
  }
}
import { filedPartyWhere } from "../constants/case-party.constants";

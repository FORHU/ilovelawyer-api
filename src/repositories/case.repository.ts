import { filedPartyWhere } from "../constants/case-party.constants";
import { flagCaseFiles } from "./case-file-cleanup";
import prisma from "../lib/prisma";
import CaseAccess from "../utils/case-access";
import { AudioOverviewLanguage, CaseStatus, ClientSide, Prisma } from "@prisma/client";
import { getStableProxyFileUrl } from "../utils/s3";
import { organizationIdOf, scopeWhere, type WorkspaceScope } from "../utils/workspace";

/** Case Portfolio's sort: Created, Last updated or Last opened (by the requesting user). */
export type CaseListSort = "created" | "updated" | "opened";
export type CaseListOrder = "asc" | "desc";

/** The creator, for "Created by" — with whether they're still in the case's organization. In a
 * lawyer's own workspace there is no organization: the creator is the owner, always "in" it, so no
 * membership is looked up (withCreator then reports them as a member). */
function creatorSelect(scope: WorkspaceScope) {
  return {
    select: {
      id: true,
      name: true,
      username: true,
      avatar: { select: { s3Key: true } },
      organizationMemberships: scope.organizationId
        ? { where: { organizationId: scope.organizationId, status: "ACCEPTED" as const }, select: { id: true } }
        : { take: 0, select: { id: true } },
    },
  };
}

type CreatorRow = {
  id: string;
  name: string | null;
  username: string;
  avatar: { s3Key: string | null } | null;
  organizationMemberships: { id: string }[];
};

/** Swaps the raw `user` relation for `createdBy`: null once the account is deleted, in which case
 * the row's createdByName still names them. */
function withCreator<T extends { user: CreatorRow | null }>({ user, ...row }: T, ownWorkspace = false) {
  return {
    ...row,
    createdBy: user
      ? {
          id: user.id,
          name: user.name || user.username,
          avatarUrl: user.avatar?.s3Key ? getStableProxyFileUrl(user.avatar.s3Key) : null,
          isMember: ownWorkspace || user.organizationMemberships.length > 0,
        }
      : null,
  };
}

export interface PartyInput {
  name: string;
  designation: string;
  descriptor?: string | null;
}

export interface CaseData {
  caseName?: string;
  actionType?: string;
  jurisdiction?: string | null;
  /** Null: outside the UK or not known yet; outsideUk tells which. */
  ukJurisdiction?: string | null;
  /** Client app only: the client said the case is outside the UK. */
  outsideUk?: boolean;
  /** Client app only: CaseArea codes (CaseAreaSvc.forCase). */
  caseAreas?: string[];
  /** Client app only: the CaseArea codes the client picked, kept as they are when Jev replaces
   * `caseAreas` once the case is ready. */
  clientCaseAreas?: string[];
  clientSide?: ClientSide | null;
  /** Client app only, on create: the lawyer chosen before the case existed (Case.chosenLawyerId). */
  chosenLawyerId?: string | null;
  notes?: string | null;
  parties?: PartyInput[];
  /** The service-to-service intake tool can replace only its own proposed participants. */
  intakeToolParties?: boolean;
  /** The language the case's AI analysis panels answer in (Case.language). Unset falls through to
   * the column's own "en" default — only KR-tenant creation sets this, to "ko". */
  language?: string;
}

export default class CaseRepo {
  /**
   * userId is stamped for "created by" attribution only — every read/update/delete below scopes
   * by the workspace (scopeWhere): a firm's case is a shared org resource once created, and an own
   * workspace's is the owner's.
   * createdByName keeps the creator's name for after their account is gone.
   */
  static async create(scope: WorkspaceScope, userId: string, data: CaseData & { caseName: string; confidential?: boolean }, db: Prisma.TransactionClient = prisma) {
    const { parties, ...caseFields } = data;
    const creator = await db.user.findUnique({ where: { id: userId }, select: { name: true, username: true } });

    return db.case.create({
      data: {
        organizationId: organizationIdOf(scope),
        userId,
        createdByName: creator?.name || creator?.username,
        ...caseFields,
        parties: parties ? { create: parties } : undefined,
      },
      include: { parties: { where: filedPartyWhere } },
    });
  }

  /** `userId` scopes the joined "Last opened" (CaseView) to the requesting user — each row comes
   * back with a flat `lastOpenedAt` (null if this user has never opened that case) instead of the
   * raw `views` relation. */
  /** `createdBy` narrows to one creator's cases (the "Created by me" / per-member filter). */
  static async list(
    scope: WorkspaceScope,
    userId: string,
    page: number,
    limit: number,
    search?: string,
    status: CaseStatus = "ACTIVE",
    createdBy?: string,
    sort: CaseListSort = "updated",
    order: CaseListOrder = "desc",
  ) {
    const skip = (page - 1) * limit;

    // A confidential case (#346) is left out for anyone walled off from it (D4).
    const where: Prisma.CaseWhereInput = {
      ...scopeWhere(scope),
      status,
      AND: [CaseAccess.visibleWhere(userId)],
      ...(createdBy && scope.organizationId ? { userId: createdBy } : {}),
      ...(search
        ? {
            OR: [
              { caseName: { contains: search, mode: "insensitive" as const } },
              { parties: { some: { ...filedPartyWhere, name: { contains: search, mode: "insensitive" as const } } } },
            ],
          }
        : {}),
    };

    const include = {
      parties: { where: filedPartyWhere },
      views: { where: { userId }, select: { lastOpenedAt: true } },
      user: creatorSelect(scope),
    };

    let total: number;
    let rows: Prisma.CaseGetPayload<{ include: typeof include }>[];
    if (sort === "opened") {
      ({ total, rows } = await CaseRepo.pageByLastOpened(where, userId, skip, limit, order, include));
    } else {
      [total, rows] = await prisma.$transaction([
        prisma.case.count({ where }),
        prisma.case.findMany({
          where,
          skip,
          take: limit,
          // id as a tiebreaker so rows with the same timestamp can't swap between pages.
          orderBy: [sort === "created" ? { createdAt: order } : { updatedAt: order }, { id: order }],
          include,
        }),
      ]);
    }

    const data = rows.map(({ views, ...row }) => ({ ...withCreator(row, !scope.organizationId), lastOpenedAt: views[0]?.lastOpenedAt ?? null }));
    return { total, data };
  }

  /** "Last opened" is per user (CaseView), so it can't be a plain orderBy on Case: the cases this
   * user has opened come first, by when they last opened them (in `order`), then the ones they've
   * never opened — last in either direction, newest update first — so flipping the order never
   * buries the opened cases under a run of never-opened ones. One page can straddle the two runs,
   * so the never-opened query picks up from wherever the opened run ends. */
  private static async pageByLastOpened<I extends Prisma.CaseInclude>(
    where: Prisma.CaseWhereInput,
    userId: string,
    skip: number,
    limit: number,
    order: CaseListOrder,
    include: I,
  ) {
    const openedWhere = { userId, case: where };
    const neverOpenedWhere: Prisma.CaseWhereInput = { AND: [where, { views: { none: { userId } } }] };

    const [total, openedTotal, opened] = await prisma.$transaction([
      prisma.case.count({ where }),
      prisma.caseView.count({ where: openedWhere }),
      prisma.caseView.findMany({
        where: openedWhere,
        orderBy: [{ lastOpenedAt: order }, { caseId: order }],
        skip,
        take: limit,
        select: { caseId: true },
      }),
    ]);

    const remaining = limit - opened.length;
    const [openedRows, neverOpenedRows] = await prisma.$transaction([
      prisma.case.findMany({ where: { id: { in: opened.map((v) => v.caseId) } }, include }),
      prisma.case.findMany({
        where: neverOpenedWhere,
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        skip: Math.max(0, skip - openedTotal),
        take: Math.max(0, remaining),
        include,
      }),
    ]);

    // findMany by id doesn't keep the lastOpenedAt order — put it back.
    const byId = new Map(openedRows.map((row) => [row.id, row]));
    const orderedOpened = opened.flatMap((v) => byId.get(v.caseId) ?? []);
    return { total, rows: [...orderedOpened, ...neverOpenedRows] };
  }

  /** Records that `userId` just opened the case. Upsert on the (case, user) key. The caller has
   * already checked the case belongs to the organization. */
  static async markOpened(caseId: string, userId: string) {
    const now = new Date();
    return prisma.caseView.upsert({
      where: { caseId_userId: { caseId, userId } },
      create: { caseId, userId, lastOpenedAt: now },
      update: { lastOpenedAt: now },
    });
  }

  /** Stamps "something happened on this case" onto Case.updatedAt, which Case Portfolio shows as
   * "Last updated" and sorts by. Prisma's @updatedAt only fires when the Case row itself is
   * written, and most in-case work (documents, chat, decisions, events) writes to other tables —
   * so those write paths call this.
   * updateMany, not update, so a case deleted mid-flight is a silent no-op (same as markRefreshed).
   * The `lt` guard throttles it to at most one Case write per minute, so chatty paths (every chat
   * turn) don't hammer the row. Best-effort: callers must not let a failure here fail the user's
   * action — see CaseRepo.touchSafe. */
  static async touch(id: string) {
    const now = new Date();
    return prisma.case.updateMany({
      where: { id, updatedAt: { lt: new Date(now.getTime() - 60_000) } },
      data: { updatedAt: now },
    });
  }

  /** Fire-and-forget wrapper around touch for write paths — never throws or delays the caller. */
  static touchSafe(id: string | null | undefined) {
    if (!id) return;
    CaseRepo.touch(id).catch(() => {
      // Cosmetic timestamp — losing one bump must never fail the real write it rides along with.
    });
  }

  /**
   * For portfolio copies (rows with copiedFromCaseId): `copyVersion` numbers repeat copies of the
   * same original in order (leave, rejoin, leave again makes a second one) — null for the only
   * one. `original` is set while the user is back in the original's organization, so the copy
   * can link to it and say whether it has changed since the copy was made; null when they can't
   * open it there (not a member, or it was deleted). Other rows get null for both. Copies are
   * grouped by the workspace they're in: an organization, or a lawyer's own workspace (no
   * organization, docs/adr/0022), which is keyed by its lawyer.
   */
  static async withCopyContext<
    T extends { id: string; organizationId: string | null; userId: string | null; copiedFromCaseId: string | null; copiedAt: Date | null },
  >(rows: T[], userId: string) {
    const workspaceOf = (r: { organizationId: string | null; userId: string | null }) =>
      r.organizationId ?? (r.userId ? `user:${r.userId}` : null);
    const copies = rows.filter((r) => r.copiedFromCaseId && workspaceOf(r));
    if (copies.length === 0) return rows.map((r) => ({ ...r, copyVersion: null, original: null }));

    const sourceIds = [...new Set(copies.map((c) => c.copiedFromCaseId!))];
    const portfolioIds = [...new Set(copies.flatMap((c) => (c.organizationId ? [c.organizationId] : [])))];
    const ownerIds = [...new Set(copies.flatMap((c) => (!c.organizationId && c.userId ? [c.userId] : [])))];
    const [siblings, originals] = await Promise.all([
      prisma.case.findMany({
        where: {
          copiedFromCaseId: { in: sourceIds },
          OR: [{ organizationId: { in: portfolioIds } }, { organizationId: null, userId: { in: ownerIds } }],
        },
        select: { id: true, copiedFromCaseId: true, organizationId: true, userId: true },
        orderBy: [{ copiedAt: "asc" }, { createdAt: "asc" }],
      }),
      prisma.case.findMany({
        where: { id: { in: sourceIds }, organization: { members: { some: { userId, status: "ACCEPTED" } } } },
        select: { id: true, updatedAt: true, organization: { select: { name: true } } },
      }),
    ]);

    const groups = new Map<string, string[]>();
    for (const s of siblings) {
      const key = `${workspaceOf(s)}:${s.copiedFromCaseId}`;
      groups.set(key, [...(groups.get(key) ?? []), s.id]);
    }
    const originalById = new Map(originals.map((o) => [o.id, o]));

    return rows.map((r) => {
      if (!r.copiedFromCaseId || !workspaceOf(r)) return { ...r, copyVersion: null, original: null };
      const group = groups.get(`${workspaceOf(r)}:${r.copiedFromCaseId}`) ?? [];
      const number = group.indexOf(r.id) + 1;
      const original = originalById.get(r.copiedFromCaseId);
      return {
        ...r,
        copyVersion: group.length > 1 && number > 0 ? { number, total: group.length } : null,
        original: original
          ? {
              id: original.id,
              organizationName: original.organization?.name ?? null,
              changedSinceCopy: !!r.copiedAt && original.updatedAt > r.copiedAt,
            }
          : null,
      };
    });
  }

  static async findById(id: string, scope: WorkspaceScope) {
    const record = await prisma.case.findFirst({
      where: { id, ...scopeWhere(scope), clientPurgeAt: null },
      include: { parties: { where: filedPartyWhere }, user: creatorSelect(scope) },
    });
    return record ? withCreator(record, !scope.organizationId) : null;
  }

  /** Unscoped by organization — for background AI jobs that already hold a checked caseId. */
  static async findLanguage(id: string) {
    return prisma.case.findUnique({ where: { id }, select: { language: true, clientAppLanguage: true } });
  }

  static async findAudioOverviewLanguage(id: string) {
    return prisma.case.findUnique({ where: { id }, select: { audioOverviewLanguage: true } });
  }

  static async updateAudioOverviewLanguage(id: string, audioOverviewLanguage: AudioOverviewLanguage | null) {
    return prisma.case.update({ where: { id }, data: { audioOverviewLanguage }, select: { audioOverviewLanguage: true } });
  }

  /** Unscoped, same as findLanguage — the case header a background AI prompt opens with. */
  static async findPromptHeader(id: string) {
    return prisma.case.findUnique({
      where: { id },
      select: { caseName: true, actionType: true, jurisdiction: true, ukJurisdiction: true, language: true },
    });
  }

  /** The case details a chat edit may change, with what CaseSvc.update needs to scope the write.
   * No access check: ChatTerminalEditSvc has resolved the case and CaseSvc.update checks it. */
  static async findDetailsForChatEdit(id: string) {
    return prisma.case.findUnique({
      where: { id },
      select: { id: true, caseName: true, actionType: true, jurisdiction: true, notes: true, organizationId: true, userId: true },
    });
  }

  static async update(id: string, scope: WorkspaceScope, data: CaseData) {
    const { parties, intakeToolParties, ...caseFields } = data;

    const existing = await prisma.case.findFirst({ where: { id, ...scopeWhere(scope) }, select: { id: true } });
    if (!existing) return false;

    await prisma.$transaction(async (tx) => {
      await tx.case.update({ where: { id }, data: caseFields });

      if (parties) {
        await tx.party.deleteMany({ where: { caseId: id, ...(intakeToolParties && { intakeToolDraft: true }) } });
        if (parties.length > 0) {
          await tx.party.createMany({ data: parties.map((p) => ({ ...p, caseId: id, intakeToolDraft: !!intakeToolParties })) });
        }
      }
    });

    return true;
  }

  static async delete(id: string, scope: WorkspaceScope) {
    const where = { id, ...scopeWhere(scope) };
    return prisma.$transaction(async tx => {
      await flagCaseFiles(tx, where);
      return (await tx.case.deleteMany({ where })).count > 0;
    });
  }

  /** Archiving is a pure visibility flag (see CaseStatus on the schema) — this is the one place
   * that flips it. Find-then-update (not updateMany) since this is a genuine user-initiated
   * action with a real 404 to report, not a best-effort background write like markRefreshed
   * below, which deliberately tolerates a case having vanished mid-flight. */
  static async setStatus(id: string, scope: WorkspaceScope, status: CaseStatus) {
    const existing = await prisma.case.findFirst({ where: { id, ...scopeWhere(scope) }, select: { id: true } });
    if (!existing) return null;
    return prisma.case.update({ where: { id }, data: { status }, include: { parties: { where: filedPartyWhere } } });
  }

  /** Stamped at the end of a full CaseRefreshSvc.refresh run — not scoped by organizationId
   * since the caller already went through CaseAccess.assertCanEdit for this caseId.
   * updateMany (not update) so a case deleted mid-refresh (a real race — the automatic
   * post-extraction trigger runs up to 20s after the corpus change that scheduled it, and the
   * Chat Wonder calls upstream of this can themselves run for tens of seconds) is a silent
   * no-op rather than a P2025 throw; nothing meaningful to stamp on a row that's already gone. */
  /** Null until the case's first analysis refresh finishes (markRefreshed). */
  static async getLastRefreshedAt(id: string): Promise<Date | null> {
    const row = await prisma.case.findUnique({ where: { id }, select: { lastRefreshedAt: true } });
    return row?.lastRefreshedAt ?? null;
  }

  static async markRefreshed(id: string) {
    return prisma.case.updateMany({ where: { id }, data: { lastRefreshedAt: new Date() } });
  }

  /** Whether the case still exists at all — no organizationId/access scoping, since callers here
   * (case-refresh.service.ts, case-post-extraction.ts) already resolved access earlier, or are
   * acting on a caseId derived from a document event rather than client input, and just need to
   * know if the row is still there before doing more work on it. */
  static async exists(id: string): Promise<boolean> {
    const row = await prisma.case.findUnique({ where: { id }, select: { id: true } });
    return !!row;
  }

  /** A case's organizationId, for scoping a caseId-only lookup down to documents/chunks that
   * actually belong to it (#373) — null for a case that no longer exists, same as a case that was
   * never scoped to an organization (Case.organizationId is itself nullable, see ownedByUser). The
   * caller treats both the same way: nothing to match against, so the caseId-only filter stands. */
  static async findOrganizationId(id: string): Promise<string | null> {
    const row = await prisma.case.findUnique({ where: { id }, select: { organizationId: true } });
    return row?.organizationId ?? null;
  }

  /** Used by the post-extraction auto-trigger (case-post-extraction.ts) to skip a redundant
   * caseRefresh run when the case's READY document set hasn't actually changed since the last
   * one. Not scoped by organizationId — same reasoning as markRefreshed above. */
  static async getReadySetFingerprint(id: string): Promise<string | null> {
    const row = await prisma.case.findUnique({ where: { id }, select: { readySetFingerprint: true } });
    return row?.readySetFingerprint ?? null;
  }

  /** updateMany, not update — same case-deleted-mid-flight tolerance as markRefreshed above. */
  static async setFindingsFormatVersion(id: string, version: number) {
    return prisma.case.updateMany({ where: { id }, data: { findingsFormatVersion: version } });
  }

  /** What Law & Precedent's AI suggestions were last made from (CaseAuthorityAiSvc). */
  static async getLawPrecedentInputKey(id: string): Promise<string | null> {
    const row = await prisma.case.findUnique({ where: { id }, select: { lawPrecedentInputKey: true } });
    return row?.lawPrecedentInputKey ?? null;
  }

  /** updateMany, not update — same case-deleted-mid-flight tolerance as markRefreshed above. */
  static async setLawPrecedentInputKey(id: string, key: string | null) {
    return prisma.case.updateMany({ where: { id }, data: { lawPrecedentInputKey: key } });
  }

  /** Marks the case's findings outdated, so the next Terminal load regenerates them. */
  /** Not scoped by organizationId — the caller has already checked it may manage this case. */
  static async setConfidential(id: string, confidential: boolean) {
    await prisma.case.update({ where: { id }, data: { confidential } });
  }

  static async clearFindingsFormatVersion(id: string) {
    return prisma.case.updateMany({ where: { id }, data: { findingsFormatVersion: null } });
  }

  /** updateMany, not update — same case-deleted-mid-flight tolerance as markRefreshed above. */
  static async setReadySetFingerprint(id: string, fingerprint: string) {
    return prisma.case.updateMany({ where: { id }, data: { readySetFingerprint: fingerprint } });
  }

  /** Whether a case lives in a client's personal workspace (ilovelawyer-client, USER accounts) —
   * used by case-post-extraction.ts to run ClientOverviewSvc instead of the lawyer's
   * CaseRefreshSvc pipeline. A client never joins an organization (ClientCaseSvc.workspaceFor),
   * so "personal org, created by a USER account" is the same test requireClientAccount runs on
   * the user directly, just reached from a caseId. False for a case that no longer exists. */
  static async isClientWorkspaceCase(id: string): Promise<boolean> {
    const row = await prisma.case.findUnique({
      where: { id },
      select: { organization: { select: { isPersonal: true, createdBy: { select: { role: true } } } } },
    });
    return !!row?.organization?.isPersonal && row.organization.createdBy.role === "USER";
  }
}

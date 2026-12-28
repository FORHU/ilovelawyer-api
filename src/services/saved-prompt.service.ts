import { OrganizationRole, SavedPromptScope, SavedPromptUse, type Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";
import { hasOrgRole } from "../utils/org-role";
import OrganizationRepo from "../repositories/organization.repository";
import type { Workspace } from "../utils/workspace";

export const SAVED_PROMPT_BODY_MAX = 4000;
export const SAVED_PROMPT_TITLE_MAX = 120;
/** Most live (unarchived) firm prompts a firm may have. */
export const SAVED_PROMPTS_PER_FIRM = 500;
/** Most live personal prompts one lawyer may have. */
export const SAVED_PROMPTS_PER_USER = 500;

type Caller = Pick<Workspace, "organizationId" | "userId" | "role" | "tenantCode" | "guest">;

const authorSelect = { select: { id: true, name: true } } as const;
type Row = Prisma.SavedPromptGetPayload<{ include: { user: typeof authorSelect } }>;

export interface SavedPromptView {
  id: string;
  scope: SavedPromptScope;
  title: string;
  body: string;
  area: string | null;
  use: SavedPromptUse;
  templateKey: string | null;
  author: { id: string; name: string | null };
  /** Whether the caller may edit, share, unshare or archive it. */
  canEdit: boolean;
  archivedAt: string | null;
  updatedAt: string;
}

function canEdit(row: { userId: string; scope: SavedPromptScope; organizationId: string | null }, caller: Caller): boolean {
  if (row.userId === caller.userId) return true;
  return row.scope === "FIRM" && !!caller.organizationId && row.organizationId === caller.organizationId && !caller.guest && hasOrgRole(caller.role, OrganizationRole.ADMIN);
}

function view(row: Row, caller: Caller): SavedPromptView {
  return {
    id: row.id,
    scope: row.scope,
    title: row.title,
    body: row.body,
    area: row.area,
    use: row.use,
    templateKey: row.templateKey,
    author: { id: row.user.id, name: row.user.name },
    canEdit: canEdit(row, caller),
    archivedAt: row.archivedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Audit ids and scope only: a prompt's title or body is never written to the trail. */
async function audit(action: string, userId: string, payload: Record<string, unknown>) {
  await OrganizationRepo.writeAudit({ actorId: userId, action, payload }).catch((err) => logger.warn("saved prompt audit not written", { err, action }));
}

/**
 * Saved prompts (PH lawyer features plan, feature 15). A lawyer sees their own personal prompts
 * and their firm's shared ones; firm prompts belong to the firm the request's workspace names.
 * The author changes their own; a firm's OWNER or ADMIN also changes the firm's. A firm starts
 * with none: there are no built-in prompts.
 */
export default class SavedPromptSvc {
  static async list(caller: Caller, filter: { use?: SavedPromptUse; area?: string; q?: string; archived?: boolean } = {}): Promise<SavedPromptView[]> {
    const visible: Prisma.SavedPromptWhereInput[] = [{ userId: caller.userId, scope: "PERSONAL" }];
    if (caller.organizationId && !caller.guest) visible.push({ organizationId: caller.organizationId, scope: "FIRM" });
    const rows = await prisma.savedPrompt.findMany({
      where: {
        OR: visible,
        archivedAt: filter.archived ? { not: null } : null,
        ...(filter.use ? { use: filter.use } : {}),
        ...(filter.area ? { area: filter.area } : {}),
        ...(filter.q ? { AND: [{ OR: [{ title: { contains: filter.q, mode: "insensitive" } }, { body: { contains: filter.q, mode: "insensitive" } }] }] } : {}),
      },
      include: { user: authorSelect },
      orderBy: [{ updatedAt: "desc" }],
      take: SAVED_PROMPTS_PER_FIRM + SAVED_PROMPTS_PER_USER,
    });
    return rows.map((row) => view(row, caller));
  }

  static async create(
    caller: Caller,
    input: { title: string; body: string; scope?: SavedPromptScope; area?: string | null; use?: SavedPromptUse; templateKey?: string | null },
  ): Promise<SavedPromptView> {
    const scope = input.scope ?? "PERSONAL";
    if (scope === "FIRM") SavedPromptSvc.assertInFirm(caller);
    await SavedPromptSvc.assertRoom(caller, scope);
    const row = await prisma.savedPrompt.create({
      data: {
        userId: caller.userId,
        scope,
        organizationId: scope === "FIRM" ? caller.organizationId : null,
        tenantId: (await prisma.tenant.findUnique({ where: { code: caller.tenantCode }, select: { id: true } }))?.id ?? null,
        title: input.title.trim(),
        body: input.body.trim(),
        area: input.area?.trim() || null,
        use: input.use ?? "CHAT",
        templateKey: input.templateKey ?? null,
      },
      include: { user: authorSelect },
    });
    await audit("savedPrompt.create", caller.userId, { id: row.id, scope });
    return view(row, caller);
  }

  /** Edit, share (scope FIRM) or unshare (scope PERSONAL). Unsharing a firm prompt makes it its author's own again. */
  static async update(
    caller: Caller,
    id: string,
    input: { title?: string; body?: string; scope?: SavedPromptScope; area?: string | null; use?: SavedPromptUse; templateKey?: string | null },
  ): Promise<SavedPromptView> {
    const row = await SavedPromptSvc.loadEditable(caller, id);
    const data: Prisma.SavedPromptUpdateInput = {};
    if (input.title !== undefined) data.title = input.title.trim();
    if (input.body !== undefined) data.body = input.body.trim();
    if (input.area !== undefined) data.area = input.area?.trim() || null;
    if (input.use !== undefined) data.use = input.use;
    if (input.templateKey !== undefined) data.templateKey = input.templateKey;
    if (input.scope && input.scope !== row.scope) {
      if (input.scope === "FIRM") {
        // Only the author shares their own prompt, into the firm they are working in.
        if (row.userId !== caller.userId) throw new HttpError("Only the author can share this prompt", 403);
        SavedPromptSvc.assertInFirm(caller);
        await SavedPromptSvc.assertRoom(caller, "FIRM");
        data.scope = "FIRM";
        data.organization = { connect: { id: caller.organizationId as string } };
      } else {
        await SavedPromptSvc.assertRoom({ ...caller, userId: row.userId }, "PERSONAL");
        data.scope = "PERSONAL";
        data.organization = { disconnect: true };
      }
    }
    const updated = await prisma.savedPrompt.update({ where: { id }, data, include: { user: authorSelect } });
    await audit("savedPrompt.update", caller.userId, { id, scope: updated.scope, ...(data.scope ? { scopeChanged: true } : {}) });
    return view(updated, caller);
  }

  static async archive(caller: Caller, id: string): Promise<SavedPromptView> {
    await SavedPromptSvc.loadEditable(caller, id);
    const row = await prisma.savedPrompt.update({ where: { id }, data: { archivedAt: new Date() }, include: { user: authorSelect } });
    await audit("savedPrompt.archive", caller.userId, { id, scope: row.scope });
    return view(row, caller);
  }

  private static assertInFirm(caller: Caller) {
    if (!caller.organizationId || caller.guest) throw new HttpError("Firm prompts need a firm", 400, "FIRM_REQUIRED");
  }

  private static async assertRoom(caller: Caller, scope: SavedPromptScope) {
    const where: Prisma.SavedPromptWhereInput =
      scope === "FIRM" ? { organizationId: caller.organizationId, scope: "FIRM", archivedAt: null } : { userId: caller.userId, scope: "PERSONAL", archivedAt: null };
    const limit = scope === "FIRM" ? SAVED_PROMPTS_PER_FIRM : SAVED_PROMPTS_PER_USER;
    if ((await prisma.savedPrompt.count({ where })) >= limit) {
      throw new HttpError(scope === "FIRM" ? `A firm can keep up to ${limit} prompts` : `You can keep up to ${limit} prompts`, 400, "SAVED_PROMPT_LIMIT");
    }
  }

  /** 404 for a prompt the caller can't see; 403 for one they can see but not change. */
  private static async loadEditable(caller: Caller, id: string) {
    const row = await prisma.savedPrompt.findUnique({ where: { id } });
    const visible = row && !row.archivedAt && (row.userId === caller.userId
      || (row.scope === "FIRM" && !!caller.organizationId && !caller.guest && row.organizationId === caller.organizationId));
    if (!row || !visible) throw new HttpError("Saved prompt not found", 404);
    if (!canEdit(row, caller)) throw new HttpError("Only the author, an owner or an admin can change this prompt", 403);
    return row;
  }
}

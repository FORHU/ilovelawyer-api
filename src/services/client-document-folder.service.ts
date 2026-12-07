import type { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import type { ClientWorkspace } from "./client-case.service";
import HttpError from "../utils/http-error";
import { maskResidentNumbers } from "../utils/kr-resident-number";

export function clientFolderCase(workspace: ClientWorkspace, caseId: string) {
  return {
    id: caseId,
    organizationId: workspace.id,
    status: "ACTIVE",
    clientPurgeAt: null,
    organization: { isPersonal: true, createdBy: { role: "USER" }, tenant: { code: workspace.tenantCode } },
  } satisfies Prisma.CaseWhereInput;
}

export async function lockClientFolderCase(tx: Prisma.TransactionClient, workspace: ClientWorkspace, caseId: string) {
  // PostgreSQL rechecks the current row after waiting for a concurrent archive or purge.
  const owned = await tx.$queryRaw<Array<{ id: string }>>`SELECT c.id FROM "Case" c
    JOIN "Organization" o ON o.id = c."organizationId" AND o."isPersonal"
    JOIN "User" owner ON owner.id = o."createdById" AND owner.role = 'USER'
    JOIN "Tenant" t ON t.id = o."tenantId" AND t.code = ${workspace.tenantCode}
    WHERE c.id = ${caseId} AND o.id = ${workspace.id} AND c.status = 'ACTIVE' AND c."clientPurgeAt" IS NULL
    FOR UPDATE OF c`;
  if (!owned.length) throw new HttpError("Case not found", 404);
}

/** The case's top-level, active folder for `name` (matched without regard to case), the client's
 * own first; created as the client's (origin USER) when there's none. How the old flat-folder
 * endpoints, which only know names, map onto Folder. Call inside a transaction that holds
 * lockClientFolderCase, so two requests can't both create it. */
export async function topLevelFolderFor(tx: Prisma.TransactionClient, caseId: string, name: string, createdById: string): Promise<string> {
  const existing = await tx.folder.findMany({
    where: { caseId, parentId: null, status: "ACTIVE", name: { equals: name, mode: "insensitive" } },
    select: { id: true, origin: true },
    orderBy: { createdAt: "asc" },
  });
  const found = existing.find((f) => f.origin === "USER") ?? existing[0];
  if (found) return found.id;
  return (await tx.folder.create({ data: { caseId, name, origin: "USER", createdById } })).id;
}

/**
 * The old flat-folder endpoints (GET/POST /api/client/cases/:caseId/documents/folders), kept for
 * the mobile app, which only knows top-level folder names. Since client upload parity phase 2 they
 * read and write Folder: the names are the case's top-level active folders. The client web app uses
 * the nested /folders endpoints instead (ClientUploadSvc).
 */
export default class ClientFolders {
  static async list(workspace: ClientWorkspace, caseId: string) {
    const result = await prisma.case.findFirst({ where: clientFolderCase(workspace, caseId), select: {
      folders: { where: { parentId: null, status: "ACTIVE" }, orderBy: [{ name: "asc" }, { createdAt: "asc" }], select: { name: true } },
    } });
    if (!result) throw new HttpError("Case not found", 404);
    // Duplicate names are allowed in Folder; a flat list shows each name once.
    const seen = new Set<string>();
    const folders = result.folders.map((f) => f.name).filter((name) => !seen.has(name.toLowerCase()) && !!seen.add(name.toLowerCase()));
    return { folders };
  }

  static async create(workspace: ClientWorkspace, userId: string, caseId: string, value: string) {
    const name = maskResidentNumbers(value.trim(), workspace.tenantCode);
    return prisma.$transaction(async tx => {
      await lockClientFolderCase(tx, workspace, caseId);
      const matching = await tx.folder.count({ where: { caseId, parentId: null, status: "ACTIVE", name: { equals: name, mode: "insensitive" } } });
      if (matching) throw new HttpError("A folder with that name already exists", 409, "FOLDER_EXISTS");
      await tx.folder.create({ data: { caseId, name, origin: "USER", createdById: userId } });
      return { name };
    });
  }
}

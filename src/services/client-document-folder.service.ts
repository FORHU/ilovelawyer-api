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

export default class ClientFolders {
  static async list(workspace: ClientWorkspace, caseId: string) {
    const result = await prisma.case.findFirst({ where: clientFolderCase(workspace, caseId), select: {
      clientDocumentFolders: { orderBy: { name: "asc" }, select: { name: true } },
    } });
    if (!result) throw new HttpError("Case not found", 404);
    return { folders: result.clientDocumentFolders.map(folder => folder.name) };
  }

  static async create(workspace: ClientWorkspace, caseId: string, value: string) {
    const name = maskResidentNumbers(value.trim(), workspace.tenantCode);
    return prisma.$transaction(async tx => {
      await lockClientFolderCase(tx, workspace, caseId);
      const matching = await tx.$queryRaw<Array<{ name: string }>>`SELECT name FROM "ClientDocumentFolder"
        WHERE "caseId" = ${caseId} AND lower(name) = lower(${name}) LIMIT 1`;
      if (matching.length) throw new HttpError("A folder with that name already exists", 409, "FOLDER_EXISTS");
      const created = await tx.clientDocumentFolder.createMany({ data: [{ caseId, name }], skipDuplicates: true });
      if (!created.count) throw new HttpError("A folder with that name already exists", 409, "FOLDER_EXISTS");
      return { name };
    });
  }
}

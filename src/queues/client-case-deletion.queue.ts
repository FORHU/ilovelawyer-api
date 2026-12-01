import cron from "node-cron";
import prisma from "../lib/prisma";
import { withCronLock } from "../lib/cron-lock";
import ClientCaseDeletionSvc from "../services/client-case-deletion.service";
import logger from "../utils/logger";

export async function purgeDueClientCases(now = new Date()) {
  let cursor: string | undefined;
  for (;;) {
    const rows: { id: string }[] = await prisma.case.findMany({
      where: { clientPurgeAt: { lte: now }, organization: { isPersonal: true }, user: { role: "USER" }, ...(cursor && { id: { gt: cursor } }) },
      select: { id: true }, orderBy: { id: "asc" }, take: 100,
    });
    if (!rows.length) return;
    for (const { id } of rows) {
      try { await ClientCaseDeletionSvc.purge(id, now); }
      catch (err) { logger.error("Client case purge will retry", { caseId: id, err }); }
      cursor = id;
    }
  }
}

export function startClientCaseDeletion() {
  return cron.schedule("35 2 * * *", () =>
    withCronLock("client-case-deletion", () => purgeDueClientCases()).catch(err => logger.error("Client case purge failed", { err })),
  { timezone: "UTC", noOverlap: true });
}

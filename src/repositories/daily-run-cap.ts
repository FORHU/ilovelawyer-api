import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import logger from "../utils/logger";

/** The tables that keep a client case's daily-cap bookkeeping (`runDay` / `runsOnDay`, keyed by
 * `caseId`): the Overview's and the Intake's. */
type DailyRunTable = "CaseClientOverview" | "CaseClientIntake";

/** The UTC day `at` falls on, as Postgres reads a DATE. */
function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** Claims one of today's runs in a single statement: creates the row at 1 on a case with none,
 * starts a new UTC day at 1, or adds one while still under `cap`. Returns null once today's cap
 * is used. One statement, so two triggers at once (a batch of uploads finishing together, or a
 * press landing beside the automatic run) can neither clash on the new row nor both pass the
 * cap check and go over it. */
export async function claimDailyRun(table: DailyRunTable, caseId: string, today: Date, cap: number): Promise<{ leftToday: number } | null> {
  const t = Prisma.raw(`"${table}"`);
  const rows = await prisma.$queryRaw<{ runsOnDay: number }[]>`
    INSERT INTO ${t} ("caseId", "runDay", "runsOnDay", "updatedAt")
    VALUES (${caseId}, ${utcDay(today)}::date, 1, now())
    ON CONFLICT ("caseId") DO UPDATE SET
      "runsOnDay" = CASE WHEN ${t}."runDay" = EXCLUDED."runDay" THEN ${t}."runsOnDay" + 1 ELSE 1 END,
      "runDay" = EXCLUDED."runDay",
      "updatedAt" = now()
    WHERE ${t}."runDay" IS DISTINCT FROM EXCLUDED."runDay" OR ${t}."runsOnDay" < ${cap}
    RETURNING "runsOnDay"`;
  if (!rows.length) return null;
  return { leftToday: cap - rows[0].runsOnDay };
}

/** Gives back a run claimed on `today` that never started (another run already held the case's
 * lock, or the run couldn't be queued). Never goes below zero, and leaves a row from another day
 * alone. Never throws: a give-back that fails costs the client one run, which is what happened
 * before, and must not turn the caller's own outcome into an error. */
export async function releaseDailyRun(table: DailyRunTable, caseId: string, today: Date): Promise<void> {
  const t = Prisma.raw(`"${table}"`);
  try {
    await prisma.$executeRaw`
      UPDATE ${t} SET "runsOnDay" = "runsOnDay" - 1, "updatedAt" = now()
      WHERE "caseId" = ${caseId} AND "runDay" = ${utcDay(today)}::date AND "runsOnDay" > 0`;
  } catch (err) {
    logger.warn("Daily run cap: couldn't give back an unused run", { err, caseId, table });
  }
}

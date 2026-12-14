/**
 * Graphify backfill: sends document.ready, marked `backfill`, for every READY document of every client case,
 * so ilovelawyer-graphify builds a graph for cases made before it existed. Graphify makes the free links at once
 * and reads documents for names through the OpenAI Batch API (half price, within 24 h), only for clients who let
 * the AI read their case. Safe to run again: graphify skips a document it already has up to date.
 *
 * Run: npx ts-node --files scripts/graphify-backfill.ts [--dry-run] [--case <caseId>] [--limit <n>]
 * Needs GRAPHIFY_ENABLED=true and GRAPHIFY_EVENTS_QUEUE_URL. Progress on graphify's side: `npm run backfill:status` there.
 */
import * as dotenv from "dotenv";
dotenv.config();

import prisma from "../src/lib/prisma";
import { sendMessageBatch } from "../src/lib/sqs";
import { GRAPHIFY_ENABLED, GRAPHIFY_EVENTS_QUEUE_URL } from "../src/config";
import { graphifyMessage } from "../src/services/graphify-events.service";

const PAGE = 500;

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const caseId = arg("--case");
  const limit = arg("--limit") ? Number(arg("--limit")) : Infinity;
  if (!Number.isFinite(limit) && arg("--limit")) throw new Error("--limit must be a number");
  if (!dryRun && (!GRAPHIFY_ENABLED || !GRAPHIFY_EVENTS_QUEUE_URL)) {
    throw new Error("Set GRAPHIFY_ENABLED=true and GRAPHIFY_EVENTS_QUEUE_URL first (or pass --dry-run).");
  }

  // The same documents GraphifyEventsSvc sends events for: client workspace cases (a USER's personal
  // organization) that aren't being purged.
  const where = {
    ragStatus: "READY" as const,
    caseId: caseId ?? { not: null },
    case: { clientPurgeAt: null, organization: { isPersonal: true, createdBy: { role: "USER" as const } } },
  };

  let sent = 0;
  const cases = new Set<string>();
  let cursor: string | undefined;
  while (sent < limit) {
    const docs = await prisma.document.findMany({
      where,
      select: { id: true, caseId: true },
      orderBy: { id: "asc" },
      take: Math.min(PAGE, limit - sent),
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    if (!docs.length) break;
    const bodies = docs.map((d) => graphifyMessage({ type: "document.ready", documentId: d.id, caseId: d.caseId!, backfill: true }));
    if (!dryRun) await sendMessageBatch(GRAPHIFY_EVENTS_QUEUE_URL, bodies);
    for (const d of docs) cases.add(d.caseId!);
    sent += docs.length;
    cursor = docs[docs.length - 1].id;
    console.log(`${dryRun ? "Would send" : "Sent"} ${sent} document(s) so far, across ${cases.size} case(s).`);
  }

  console.log(
    sent
      ? `${dryRun ? "Dry run: would send" : "Done: sent"} ${sent} document(s) from ${cases.size} client case(s).`
      : "No READY client-case documents found.",
  );
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

/**
 * Staff only, once, at the quotation-removal release (docs/quotation-removal-runbook.md). Withdraws
 * every quote still DRAFT or SENT and tells its lawyer and its client, once. Touches no payment,
 * refund, earning, wallet or withdrawal row.
 *
 *   npx ts-node --files scripts/withdraw-open-quotations.ts                 dry run: prints counts and ids, writes nothing
 *   npx ts-node --files scripts/withdraw-open-quotations.ts --apply         does it
 *   npx ts-node --files scripts/withdraw-open-quotations.ts --apply --allow-production    the same on production
 *
 * Runs against whatever DATABASE_URL points at, and prints that database's host first (never the
 * password). It refuses to write unless --allow-production is also given when NODE_ENV=production OR
 * the host is not this machine (that run needs Joel's yes, as a deployment does). Safe to run
 * again: a second run changes nothing and sends nothing twice.
 */
import prisma from "../src/lib/prisma";
import QuotationRemovalSvc from "../src/services/quotation-removal.service";
import { databaseTarget } from "../src/utils/database-host";

const flag = (name: string) => process.argv.includes(`--${name}`);

async function main() {
  const apply = flag("apply");
  const production = process.env.NODE_ENV === "production";
  const target = databaseTarget(process.env.DATABASE_URL);
  console.log(`Database: host ${target.host}, name ${target.name}${target.local ? " (this machine)" : " (NOT this machine)"}`);
  if (apply && (production || !target.local) && !flag("allow-production")) {
    throw new Error(`${production ? "NODE_ENV is production" : `The database host is ${target.host}, not this machine`}: add --allow-production to write. This needs Joel's yes first.`);
  }
  console.log(`${apply ? "APPLY" : "DRY RUN (nothing is written; add --apply to write)"}${production ? " [production]" : ""}`);
  const report = await QuotationRemovalSvc.run({ apply, log: (line) => console.log(line) });
  console.log(`\nDRAFT or SENT quotes found: ${report.found}`);
  for (const [group, n] of Object.entries(report.groups).sort()) console.log(`  ${group}: ${n}`);
  if (report.quotes.length) console.log(`quote id / request id (ids only):\n${report.quotes.map((q) => `  ${q.quotationId} ${q.requestId}`).join("\n")}`);
  if (apply) console.log(`withdrawn: ${report.withdrawn}, moved on or not routed (left as they were): ${report.movedOn}`);
  const n = report.notices;
  console.log(
    apply
      ? `notices: sent ${n.sent}, failed ${n.failed} (a later --apply tries them again), unconfirmed ${n.unconfirmed} (a run died before saying; never sent again, check by hand), already sent ${n.alreadySent}, skipped (no recipient) ${n.skipped}`
      : `notices it would send: ${n.wouldSend} (already sent ${n.alreadySent}, skipped ${n.skipped}, unconfirmed ${n.unconfirmed})`,
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit();
  });

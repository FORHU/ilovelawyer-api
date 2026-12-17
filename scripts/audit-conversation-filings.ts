/** Run with node --env-file=.env --require ts-node/register/transpile-only scripts/audit-conversation-filings.ts.
 * The report contains identifiers and affected surface counts; it never emits conversation text. */
import { Prisma } from "@prisma/client";
import prisma from "../src/lib/prisma";
import { caseFilingReviews } from "../src/services/client-filing-audit.service";

async function main() {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw Error("Use a local audit database.");
  let cursor: string | undefined;
  let cases = 0, quarantined = 0;
  for (;;) {
    const last = await prisma.$transaction(async tx => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      const page = await tx.case.findMany({
        where: { conversationFilings: { some: { filingScope: { equals: Prisma.DbNull } } } }, select: { id: true },
        orderBy: { id: "asc" }, take: 40, ...(cursor && { cursor: { id: cursor }, skip: 1 }),
      });
      const reviews = await caseFilingReviews(page.map(row => row.id), tx);
      for (const [caseId, review] of reviews) {
        const [messages, drafts, intakes, questions, requests, handoffs, overviews] = await Promise.all([
          tx.intakeMessage.count({ where: { caseId } }),
          tx.clientConversationTurn.count({ where: { filedCaseId: caseId, draft: { not: null } } }),
          tx.caseClientIntake.count({ where: { caseId } }),
          tx.caseQuestions.count({ where: { caseId } }),
          tx.clientRequest.count({ where: { caseId, brief: { not: Prisma.DbNull } } }),
          tx.approvedHandoff.count({ where: { caseId } }),
          tx.caseClientOverview.count({ where: { caseId } }),
        ]);
        console.log(JSON.stringify({ caseId, ...review, potentiallyDerived: { caseTitles: 1, messages, drafts, intakes, questions, requests, handoffs, overviews } }));
        cases++;
        if (review.quarantine) quarantined++;
      }
      return page.at(-1)?.id;
    }, { timeout: 60000 });
    if (!last) break;
    cursor = last;
  }
  console.log(JSON.stringify({ mode: "read-only", cases, quarantined }));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());

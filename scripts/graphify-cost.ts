/**
 * Graphify cost per case, from LlmUsage (graphify reports every luna call in its signed callback; Batch API calls are
 * priced at half). Lists the spend per client case on reading documents and naming groups, summarised, with the
 * dearest cases and, given a budget, the cases over it.
 *
 * Run: npm run graphify:cost -- [--days 30] [--budget 0.50] [--case <caseId>]
 */
import * as dotenv from "dotenv";
dotenv.config();

import prisma from "../src/lib/prisma";
import { GRAPHIFY_USAGE_FEATURES } from "../src/utils/graphify-callback";
import { CaseCost, summariseCaseCosts } from "../src/utils/graphify-cost";

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

const usd = (n: number | null) => (n === null ? "-" : `$${n.toFixed(n < 1 ? 4 : 2)}`);

async function main() {
  const days = Number(arg("--days") ?? 30);
  const budget = arg("--budget") !== undefined ? Number(arg("--budget")) : undefined;
  const caseId = arg("--case");
  const since = new Date(Date.now() - days * 24 * 3600_000);
  const features: string[] = Object.values(GRAPHIFY_USAGE_FEATURES);

  const rows = await prisma.llmUsage.groupBy({
    by: ["caseId", "feature"],
    where: { feature: { in: features }, createdAt: { gte: since }, caseId: caseId ?? { not: null } },
    _sum: { estimatedCostUsd: true },
    _count: { _all: true },
  });
  const byCase = new Map<string, CaseCost>();
  for (const r of rows) {
    const c = byCase.get(r.caseId!) ?? { caseId: r.caseId!, entitiesUsd: 0, clustersUsd: 0, totalUsd: 0, calls: 0 };
    const cost = r._sum.estimatedCostUsd ?? 0;
    if (r.feature === GRAPHIFY_USAGE_FEATURES.clusters) c.clustersUsd += cost;
    else c.entitiesUsd += cost;
    c.totalUsd += cost;
    c.calls += r._count._all;
    byCase.set(c.caseId, c);
  }
  const costs = [...byCase.values()];
  const s = summariseCaseCosts(costs, budget);

  console.log(`Graphify cost per case, last ${days} day(s)${caseId ? `, case ${caseId}` : ""}`);
  console.log(`  cases ${s.cases}   total ${usd(s.totalUsd)}   mean ${usd(s.meanUsd)}   median ${usd(s.medianUsd)}   p95 ${usd(s.p95Usd)}   max ${usd(s.maxUsd)}`);
  const top = [...costs].sort((a, b) => b.totalUsd - a.totalUsd).slice(0, 10);
  if (top.length) {
    console.log("\nDearest cases (reading documents + naming groups = total, usage rows)");
    for (const c of top) console.log(`  ${c.caseId}  ${usd(c.entitiesUsd)} + ${usd(c.clustersUsd)} = ${usd(c.totalUsd)}  (${c.calls})`);
  }
  if (budget !== undefined) {
    console.log(s.overBudget.length ? `\n${s.overBudget.length} case(s) over the ${usd(budget)} budget.` : `\nEvery case is within the ${usd(budget)} budget.`);
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

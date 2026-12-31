/** One case's graphify spend: reading its documents (graphifyEntities) and naming its groups (graphifyClusters). */
export interface CaseCost {
  caseId: string;
  entitiesUsd: number;
  clustersUsd: number;
  totalUsd: number;
  calls: number;
}

export interface CostSummary {
  cases: number;
  totalUsd: number;
  meanUsd: number | null;
  medianUsd: number | null;
  p95Usd: number | null;
  maxUsd: number | null;
  /** Cases above the budget, dearest first; empty without a budget. */
  overBudget: CaseCost[];
}

function nearestRank(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

/** Per-case totals summarised, and the cases over `budgetUsd` when one is given. */
export function summariseCaseCosts(costs: CaseCost[], budgetUsd?: number): CostSummary {
  const totals = costs.map((c) => c.totalUsd).sort((a, b) => a - b);
  const totalUsd = totals.reduce((sum, n) => sum + n, 0);
  return {
    cases: costs.length,
    totalUsd,
    meanUsd: costs.length ? totalUsd / costs.length : null,
    medianUsd: nearestRank(totals, 0.5),
    p95Usd: nearestRank(totals, 0.95),
    maxUsd: totals.at(-1) ?? null,
    overBudget: budgetUsd === undefined ? [] : costs.filter((c) => c.totalUsd > budgetUsd).sort((a, b) => b.totalUsd - a.totalUsd),
  };
}

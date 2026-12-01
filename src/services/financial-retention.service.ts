import prisma from "../lib/prisma";

type Market = "UK" | "KR" | "PH";

export function financialRetentionCutoff(market: Market, now: Date, settings = process.env) {
  // PH expiry depends on tax filing and hold records. retainedAt only records account closure.
  if (market === "PH") return null;
  const value = settings[`FINANCIAL_RETENTION_YEARS_${market}`] ?? { UK: "6", KR: "5" }[market];
  if (!/^[1-9]\d*$/.test(value)) return null;
  const cutoff = new Date(now);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - Number(value));
  if (!Number.isFinite(cutoff.getTime())) return null;
  if (cutoff.getUTCMonth() !== now.getUTCMonth()) cutoff.setUTCDate(0);
  return cutoff;
}

export async function pruneFinancialArchive(now = new Date()) {
  return Promise.all((["UK", "KR", "PH"] as const).map(async market => {
    const cutoff = financialRetentionCutoff(market, now);
    if (!cutoff) return;
    const archive = { userId: null, retentionMarket: market, retainedAt: { lte: cutoff } };
    const payment = { ...archive, refunds: { none: { updatedAt: { gt: cutoff } } } };
    await prisma.$transaction([
      prisma.clientPayment.deleteMany({ where: payment }),
      prisma.accountAiTopUp.deleteMany({ where: { ...archive, OR: [{ grantedAt: null }, { grantedAt: { lte: cutoff } }] } }),
      prisma.paymentPlanSubscription.deleteMany({ where: { ...archive, updatedAt: { lte: cutoff }, status: { notIn: ["ACTIVE", "PAST_DUE"] } } }),
    ]);
  }));
}

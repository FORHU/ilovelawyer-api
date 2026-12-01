import prisma from "../../src/lib/prisma";
import { PAYMENT_PLAN_DEFAULT_TIERS, currencyOfTiers, legacyFeeUsd } from "../../src/constants/payment-plan.constants";
import { CLIENT_PRICING_DEFAULTS } from "../../src/constants/client-pricing.constants";
import { LAWYER_PRICING_DEFAULTS } from "../../src/constants/lawyer-pricing.constants";

// The deployment-region boundary Tenant rows — see docs/adr/0002-tenant-region-boundary.md.
// `code` matches the Jurisdiction enum / subdomain convention already used by
// jurisdiction-host.ts ("PH", "UK"). Idempotent — upserts on code, safe to re-run.
const TENANTS = [
  { code: "PH", name: "Philippines" },
  { code: "UK", name: "United Kingdom" },
  { code: "KR", name: "South Korea" },
] as const;

export async function seedTenants() {
  for (const tenant of TENANTS) {
    const { id: tenantId } = await prisma.tenant.upsert({
      where: { code: tenant.code },
      update: { name: tenant.name },
      create: tenant,
    });

    // A fresh database runs the payment_plan_tiers migration before any Tenant exists, so its
    // backfill seeds nothing — without these, every lawyer would have no tier and be locked.
    // Create-only: a tier an admin has since edited is left as it is. createdAt === updatedAt is
    // how the admin Settings page tells a never-edited default tier, same as the migration's rows.
    // Each tier is priced in the site's currency: that of the tiers it already has (a site never mixes
    // currencies), or its local default for a new site (pesos on PH, won on KR).
    const existing = await prisma.paymentPlan.findMany({ where: { tenantId, planType: "B2B_SUBSCRIPTION" }, select: { priceMinor: true, currency: true, feeUsd: true, level: true } });
    const planCurrency = currencyOfTiers(existing, tenant.code);
    for (const { priceMinor, ...tier } of PAYMENT_PLAN_DEFAULT_TIERS) {
      const now = new Date();
      const amountMinor = priceMinor[planCurrency];
      await prisma.paymentPlan.upsert({
        where: { tenantId_planType_code: { tenantId, planType: "B2B_SUBSCRIPTION", code: tier.code } },
        update: {},
        create: {
          tenantId,
          planType: "B2B_SUBSCRIPTION",
          ...tier,
          clientRequestLimit: tenant.code === "KR" ? 0 : tier.clientRequestLimit,
          priceMinor: amountMinor,
          currency: planCurrency,
          feeUsd: legacyFeeUsd(amountMinor, planCurrency),
          createdAt: now,
          updatedAt: now,
        },
      });
    }

    // The client app's prices, same create-only rule (client_pricing_seed seeded the tenants that
    // existed when it ran).
    const { currency } = CLIENT_PRICING_DEFAULTS;
    const b2c = [
      { planType: "B2C_CASE" as const, ...CLIENT_PRICING_DEFAULTS.case, isDefault: false },
      ...CLIENT_PRICING_DEFAULTS.packs.map((p) => ({ planType: "B2C_TOP_UP" as const, ...p })),
    ];
    for (const { planType, code, ...row } of b2c) {
      const now = new Date();
      await prisma.paymentPlan.upsert({
        where: { tenantId_planType_code: { tenantId, planType, code } },
        update: {},
        create: { tenantId, planType, code, ...row, currency, feeUsd: 0, includedAllowanceUsd: 0, caseLimit: 0, createdAt: now, updatedAt: now },
      });
    }
    // What lawyers pay (#598), same create-only rule (lawyer_pricing_seed seeded the tenants that
    // existed when it ran).
    const lawyer = [
      { planType: "LAWYER_INTRO_FEE" as const, ...LAWYER_PRICING_DEFAULTS.introFee, level: 0, creditMinor: null },
      ...LAWYER_PRICING_DEFAULTS.packs.map((p) => ({ planType: "LAWYER_AI_TOP_UP" as const, ...p })),
    ];
    for (const { planType, code, ...row } of lawyer) {
      const now = new Date();
      await prisma.paymentPlan.upsert({
        where: { tenantId_planType_code: { tenantId, planType, code } },
        update: {},
        create: { tenantId, planType, code, ...row, currency: LAWYER_PRICING_DEFAULTS.currency, feeUsd: 0, includedAllowanceUsd: 0, caseLimit: 0, createdAt: now, updatedAt: now },
      });
    }
    for (const promo of CLIENT_PRICING_DEFAULTS.promos) {
      const now = new Date();
      await prisma.clientPromo.upsert({
        where: { tenantId_code: { tenantId, code: promo.code } },
        update: {},
        create: { tenantId, ...promo, currency, createdAt: now, updatedAt: now },
      });
    }
  }

  console.log(`Seeded tenants and their default subscription tiers and client prices: ${TENANTS.map((t) => t.code).join(", ")}`);
}

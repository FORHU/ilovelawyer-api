-- Which Stripe account each payment record's Stripe ids live on, now that ilovelawyer's sites can have
-- their own accounts through forhu-payment: "uk" (today's shared account), "kr" or "ph". Every existing
-- row is on the shared account, so the default covers them. A constant default is a metadata-only
-- change in Postgres 11+, so this doesn't rewrite or lock the tables for long.

-- AlterTable
ALTER TABLE "ClientPayment" ADD COLUMN "stripeTenant" TEXT NOT NULL DEFAULT 'uk';

-- AlterTable
ALTER TABLE "AccountAiTopUp" ADD COLUMN "stripeTenant" TEXT NOT NULL DEFAULT 'uk';

-- AlterTable
ALTER TABLE "UserBilling" ADD COLUMN "stripeTenant" TEXT NOT NULL DEFAULT 'uk';

-- AlterTable
ALTER TABLE "OrganizationBilling" ADD COLUMN "stripeTenant" TEXT NOT NULL DEFAULT 'uk';

-- AlterTable
ALTER TABLE "OrganizationCharge" ADD COLUMN "stripeTenant" TEXT NOT NULL DEFAULT 'uk';

-- AlterTable
ALTER TABLE "PaymentPlan" ADD COLUMN "stripeTenant" TEXT NOT NULL DEFAULT 'uk';

-- AlterTable
ALTER TABLE "PaymentPlanSubscription" ADD COLUMN "stripeTenant" TEXT NOT NULL DEFAULT 'uk';

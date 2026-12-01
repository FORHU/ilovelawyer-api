-- A tier's Stripe Price per Stripe account. PaymentPlan's own stripeProductId/stripePriceId stay the
-- shared account's ("uk" in forhu-payment); a site's own account ("kr", "ph") keeps its own here, so
-- new subscribers on that account and lawyers who subscribed on the shared one before can both change
-- tier. That makes PaymentPlan.stripeTenant (added by 20261127120000_stripe_tenant, never used)
-- redundant: PaymentPlan's ids are always the shared account's.

-- AlterTable
ALTER TABLE "PaymentPlan" DROP COLUMN "stripeTenant";

-- CreateTable
CREATE TABLE "PaymentPlanStripePrice" (
    "id" TEXT NOT NULL,
    "paymentPlanId" TEXT NOT NULL,
    "stripeTenant" TEXT NOT NULL,
    "stripeProductId" TEXT NOT NULL,
    "stripePriceId" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentPlanStripePrice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PaymentPlanStripePrice_stripePriceId_key" ON "PaymentPlanStripePrice"("stripePriceId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentPlanStripePrice_paymentPlanId_stripeTenant_key" ON "PaymentPlanStripePrice"("paymentPlanId", "stripeTenant");

-- AddForeignKey
ALTER TABLE "PaymentPlanStripePrice" ADD CONSTRAINT "PaymentPlanStripePrice_paymentPlanId_fkey" FOREIGN KEY ("paymentPlanId") REFERENCES "PaymentPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

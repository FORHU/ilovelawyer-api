-- The Stripe account (forhu-payment tenant) a quote payment and a wallet's Connect account live on.
-- Every existing row was made on the shared account, "uk".
ALTER TABLE "QuotationPayment" ADD COLUMN "stripeTenant" TEXT NOT NULL DEFAULT 'uk';
ALTER TABLE "Wallet" ADD COLUMN "stripeTenant" TEXT NOT NULL DEFAULT 'uk';

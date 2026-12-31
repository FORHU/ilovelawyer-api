-- Clients can't buy chat credits on any site any more (KR stopped in 20261201121300). The rows stay:
-- past ClientPayments name their pack and promo code, and those payments are financial records.
UPDATE "PaymentPlan" SET "isActive" = false, "isDefault" = false WHERE "planType" = 'B2C_TOP_UP';
UPDATE "ClientPromo" SET "isActive" = false;

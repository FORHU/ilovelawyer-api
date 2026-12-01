UPDATE "PaymentPlan" SET "isActive" = false, "isDefault" = false WHERE "planType" = 'B2C_TOP_UP' AND "tenantId" IN (SELECT id FROM "Tenant" WHERE code = 'KR');
UPDATE "ClientPromo" SET "isActive" = false WHERE "tenantId" IN (SELECT id FROM "Tenant" WHERE code = 'KR');
UPDATE "PaymentPlan" SET credits = 50 WHERE "planType" = 'B2C_CASE' AND "tenantId" IN (SELECT id FROM "Tenant" WHERE code = 'KR');

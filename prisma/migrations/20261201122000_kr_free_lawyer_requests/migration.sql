UPDATE "PaymentPlan" SET "clientRequestLimit" = 0 WHERE "planType" = 'B2B_SUBSCRIPTION' AND "tenantId" IN (SELECT id FROM "Tenant" WHERE code = 'KR');

BEGIN;
CREATE TABLE "SecurityAuditHistoricalMarket" (
  "eventId" text PRIMARY KEY REFERENCES "SecurityAuditEvent"(id) ON DELETE CASCADE,
  code text NOT NULL CHECK (code IN ('KR','PH','UK'))
);
CREATE INDEX "SecurityAuditHistoricalMarket_code_idx" ON "SecurityAuditHistoricalMarket"(code);

-- Legacy organizationId and tenantCode may both refer to the actor. Require
-- the affected organization (or a case owned by it) to corroborate the claim.
INSERT INTO "SecurityAuditHistoricalMarket" ("eventId", code)
SELECT e.id, t.code
FROM "SecurityAuditEvent" e
JOIN "Organization" o ON o.id = e."organizationId"
JOIN "Tenant" t ON t.id = o."tenantId" AND t.code = e."tenantCode"
WHERE e."adminTenantCode" IS NULL AND t.code IN ('KR','PH','UK')
  AND ((e."targetType" = 'organization' AND e."targetId" = o.id)
    OR EXISTS (
      SELECT 1 FROM "Case" c WHERE c."organizationId" = o.id
      AND c.id = COALESCE(e."caseId", CASE WHEN e."targetType"='case' THEN e."targetId" END)
    ));
COMMIT;

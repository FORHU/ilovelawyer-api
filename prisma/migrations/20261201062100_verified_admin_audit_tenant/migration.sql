-- Audit rows are append-only. Historical events use their affected
-- organization where present; never overwrite archived evidence.
ALTER TABLE "SecurityAuditEvent" ADD COLUMN "adminTenantCode" text;
CREATE INDEX "SecurityAuditEvent_adminTenantCode_createdAt_idx"
ON "SecurityAuditEvent" ("adminTenantCode","createdAt");

CREATE TABLE "TenantSupportContentVersion" (
  "id" TEXT PRIMARY KEY, "tenantCode" TEXT NOT NULL, "version" INTEGER NOT NULL,
  "content" JSONB NOT NULL, "publishedById" TEXT, "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "rolledBackFromVersion" INTEGER
);
CREATE UNIQUE INDEX "TenantSupportContentVersion_tenantCode_version_key"
  ON "TenantSupportContentVersion" ("tenantCode","version");
CREATE TABLE "TenantPersonaRoutingOverride" (
  "id" TEXT PRIMARY KEY, "tenantCode" TEXT NOT NULL, "persona" TEXT NOT NULL,
  "routingMode" "RoutingMode" NOT NULL DEFAULT 'AUTO', "manualPinnedModel" TEXT, "toolOverrides" JSONB,
  "updatedById" TEXT, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "TenantPersonaRoutingOverride_tenantCode_persona_key"
  ON "TenantPersonaRoutingOverride" ("tenantCode","persona");
ALTER TABLE "SupportTicket" ADD COLUMN "tenantCode" TEXT;
CREATE INDEX "SupportTicket_tenantCode_status_lastMessageAt_idx" ON "SupportTicket" ("tenantCode","status","lastMessageAt");
ALTER TABLE "SupportOutcome" ADD COLUMN "tenantCode" TEXT;
CREATE INDEX "SupportOutcome_tenantCode_createdAt_kind_idx" ON "SupportOutcome" ("tenantCode","createdAt","kind");

-- Each site begins with the published content its visitors saw prior to this migration.
-- Preserve published version numbers so old outcome references remain interpretable.
INSERT INTO "TenantSupportContentVersion"
SELECT v."id" || ':' || s.code, s.code, v."version", v."content", v."publishedById", v."publishedAt", v."rolledBackFromVersion"
FROM "SupportContentVersion" v CROSS JOIN (VALUES ('KR'), ('PH'), ('UK')) s(code);
INSERT INTO "SupportContentDraft" ("id","content","basedOnVersion","updatedById","updatedAt")
SELECT 'tenant:' || s.code, d."content", d."basedOnVersion", d."updatedById", d."updatedAt"
FROM "SupportContentDraft" d CROSS JOIN (VALUES ('KR'), ('PH'), ('UK')) s(code) WHERE d."id"='default';
INSERT INTO "TenantPersonaRoutingOverride"
SELECT p."id" || ':' || s.code, s.code, p."persona", p."routingMode", p."manualPinnedModel", p."toolOverrides", p."updatedById", p."updatedAt"
FROM "PersonaRoutingOverride" p CROSS JOIN (VALUES ('KR'), ('PH'), ('UK')) s(code)
WHERE p."persona"='auto' OR (p."persona",s.code) IN (('intake','UK'),('intake','PH'),('intake_kr','KR'),('legal_kr','KR'),('legal_uk','UK'),('legal','PH'));

-- The service validates case IDs against the client's workspace before recording this context.
-- Email matches and the present market of a mobile user alone do not establish historical ownership.
UPDATE "SupportTicket" t
SET "tenantCode"=site.code,
    "openUserId"=CASE WHEN t."openUserId" IS NULL THEN NULL ELSE site.code || ':' || t."openUserId" END
FROM "Case" c JOIN "Organization" o ON o.id=c."organizationId" JOIN "Tenant" site ON site.id=o."tenantId"
WHERE t.source='SIGNED_IN' AND t.context->>'caseId'=c.id AND site.code IN ('KR','PH','UK');

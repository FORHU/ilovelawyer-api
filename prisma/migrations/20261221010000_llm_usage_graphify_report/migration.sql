-- graphify sends each usage report with an id that stays the same when it resends it: record each id once.
ALTER TABLE "LlmUsage" ADD COLUMN "graphifyUsageId" TEXT;
CREATE UNIQUE INDEX "LlmUsage_graphifyUsageId_key" ON "LlmUsage" ("graphifyUsageId");

-- The tenant stamp still goes by the row's organization, case, consultation or user first. When none of them
-- names a tenant (graphify's usage for a case deleted since), keep the tenant the insert gave instead of
-- clearing it.
CREATE OR REPLACE FUNCTION stamp_llm_usage_tenant() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  given TEXT := NEW."tenantId";
BEGIN
  IF NEW."organizationId" IS NOT NULL THEN
    SELECT o."tenantId" INTO NEW."tenantId" FROM "Organization" o WHERE o.id = NEW."organizationId";
  ELSIF NEW."caseId" IS NOT NULL THEN
    SELECT CASE WHEN c."organizationId" IS NULL THEN u."tenantId" ELSE o."tenantId" END
    INTO NEW."tenantId" FROM "Case" c LEFT JOIN "Organization" o ON o.id = c."organizationId"
    LEFT JOIN "User" u ON u.id = c."userId" WHERE c.id = NEW."caseId";
  ELSIF NEW."consultationId" IS NOT NULL THEN
    SELECT CASE WHEN c."organizationId" IS NULL THEN u."tenantId" ELSE o."tenantId" END
    INTO NEW."tenantId" FROM "Consultation" c LEFT JOIN "Organization" o ON o.id = c."organizationId"
    LEFT JOIN "User" u ON u.id = c."userId" WHERE c.id = NEW."consultationId";
  ELSE
    SELECT u."tenantId" INTO NEW."tenantId" FROM "User" u WHERE u.id = NEW."userId";
  END IF;
  NEW."tenantId" := COALESCE(NEW."tenantId", given);
  RETURN NEW;
END;
$$;

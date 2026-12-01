ALTER TABLE "LlmUsage" ADD COLUMN "tenantId" TEXT;

-- Snapshot ownership at insert, including usage from workers and older API binaries.
CREATE FUNCTION stamp_llm_usage_tenant() RETURNS trigger LANGUAGE plpgsql AS $$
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
  RETURN NEW;
END;
$$;
CREATE TRIGGER llm_usage_tenant_before_insert BEFORE INSERT ON "LlmUsage"
FOR EACH ROW EXECUTE FUNCTION stamp_llm_usage_tenant();

-- Historical account ownership may have changed. Only use recorded workspace identities.
UPDATE "LlmUsage" l SET "tenantId" = o."tenantId" FROM "Organization" o WHERE o.id = l."organizationId";
UPDATE "LlmUsage" l SET "tenantId" = o."tenantId" FROM "Case" c JOIN "Organization" o ON o.id = c."organizationId"
WHERE l."organizationId" IS NULL AND c.id = l."caseId";
UPDATE "LlmUsage" l SET "tenantId" = o."tenantId" FROM "Consultation" c JOIN "Organization" o ON o.id = c."organizationId"
WHERE l."organizationId" IS NULL AND l."caseId" IS NULL AND c.id = l."consultationId";

CREATE INDEX "LlmUsage_tenantId_createdAt_idx" ON "LlmUsage" ("tenantId", "createdAt");

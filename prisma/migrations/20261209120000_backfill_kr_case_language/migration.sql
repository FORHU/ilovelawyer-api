-- Every existing case got Case.language = 'en' from the column default at creation (no code path
-- ever set it otherwise). For KR-tenant cases this made krAnalysisLocale('en') resolve to the
-- explicit-English branch, so every KR analysis panel generated in English instead of Korean.
-- Case creation now stamps 'ko' for new KR cases (see defaultCaseLanguage); this backfills
-- existing ones so their next findings/outlook/strategy/etc. refresh regenerates in Korean.
UPDATE "Case" c
SET "language" = 'ko'
WHERE c."language" = 'en'
  AND (
    (c."organizationId" IS NOT NULL AND EXISTS (
      SELECT 1 FROM "Organization" o
      JOIN "Tenant" t ON t.id = o."tenantId"
      WHERE o.id = c."organizationId" AND t.code = 'KR'
    ))
    OR (c."organizationId" IS NULL AND c."userId" IS NOT NULL AND EXISTS (
      SELECT 1 FROM "User" u
      JOIN "Tenant" t ON t.id = u."tenantId"
      WHERE u.id = c."userId" AND t.code = 'KR'
    ))
  );

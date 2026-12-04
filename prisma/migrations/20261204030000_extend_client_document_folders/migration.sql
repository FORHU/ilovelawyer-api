BEGIN;

-- Prevent a concurrent move from racing the backfill while the KR-only trigger is replaced.
LOCK TABLE "Document" IN SHARE ROW EXCLUSIVE MODE;

CREATE OR REPLACE FUNCTION remember_kr_client_document_folder() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "ClientDocumentFolder" ("caseId", "name")
    SELECT c.id, NEW.category FROM "Case" c
    JOIN "Organization" o ON o.id = c."organizationId" AND o."isPersonal"
    JOIN "User" owner ON owner.id = o."createdById" AND owner.role = 'USER'
    JOIN "Tenant" t ON t.id = o."tenantId" AND t.code IN ('KR', 'PH', 'UK')
    WHERE c.id = NEW."caseId" AND o.id = NEW."organizationId"
    ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
ALTER FUNCTION remember_kr_client_document_folder() RENAME TO remember_client_document_folder;
ALTER TRIGGER remember_kr_document_folder ON "Document" RENAME TO remember_document_folder;

INSERT INTO "ClientDocumentFolder" ("caseId", "name")
SELECT DISTINCT d."caseId", d.category FROM "Document" d
JOIN "Case" c ON c.id = d."caseId" AND c."organizationId" = d."organizationId"
JOIN "Organization" o ON o.id = c."organizationId" AND o."isPersonal"
JOIN "User" owner ON owner.id = o."createdById" AND owner.role = 'USER'
JOIN "Tenant" t ON t.id = o."tenantId" AND t.code IN ('KR', 'PH', 'UK')
WHERE d.status = 'ACTIVE' AND char_length(d.category) BETWEEN 1 AND 200
ON CONFLICT DO NOTHING;

COMMIT;

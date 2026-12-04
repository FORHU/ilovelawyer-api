BEGIN;

CREATE TABLE "ClientDocumentFolder" (
  "caseId" TEXT NOT NULL REFERENCES "Case"("id") ON UPDATE CASCADE ON DELETE CASCADE,
  "name" TEXT NOT NULL,
  PRIMARY KEY ("caseId", "name")
);
ALTER TABLE "Document" ADD COLUMN "clientCategorySet" BOOLEAN NOT NULL DEFAULT false;

-- Classifiers, bulk edits, and upload confirmations all write Document.category. Remember
-- folders in the same transaction so they survive removal or movement of their final file.
CREATE FUNCTION remember_kr_client_document_folder() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "ClientDocumentFolder" ("caseId", "name")
    SELECT c.id, NEW.category FROM "Case" c
    JOIN "Organization" o ON o.id = c."organizationId" AND o."isPersonal"
    JOIN "Tenant" t ON t.id = o."tenantId" AND t.code = 'KR'
    WHERE c.id = NEW."caseId" AND o.id = NEW."organizationId"
    ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
CREATE TRIGGER remember_kr_document_folder AFTER INSERT OR UPDATE OF category, status, "caseId", "organizationId" ON "Document"
FOR EACH ROW WHEN (NEW."caseId" IS NOT NULL AND NEW."organizationId" IS NOT NULL AND NEW.status = 'ACTIVE'
  AND char_length(NEW.category) BETWEEN 1 AND 200)
EXECUTE FUNCTION remember_kr_client_document_folder();

INSERT INTO "ClientDocumentFolder" ("caseId", "name")
SELECT DISTINCT d."caseId", d.category FROM "Document" d
JOIN "Case" c ON c.id = d."caseId" AND c."organizationId" = d."organizationId"
JOIN "Organization" o ON o.id = c."organizationId" AND o."isPersonal"
JOIN "Tenant" t ON t.id = o."tenantId" AND t.code = 'KR'
WHERE d.status = 'ACTIVE' AND char_length(d.category) BETWEEN 1 AND 200
ON CONFLICT DO NOTHING;

COMMIT;

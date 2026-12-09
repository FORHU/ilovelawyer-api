-- Client upload parity, phase 2: the client app's flat folders (ClientDocumentFolder +
-- Document.category) move to the shared, nested Folder model. Every client case gets one top-level
-- Folder per folder name it shows today, and its documents are filed in them (Document.folderId).
--
-- Who chose a name: the old trigger copied EVERY category write into ClientDocumentFolder, the AI's
-- included, so that table alone doesn't say. A name is the client's (origin USER) when a document of
-- the case was put in it by the client (clientCategorySet), or when it's remembered with no document
-- left in it (a folder the client made, or emptied). Every other category stays an AI folder.
--
-- ClientDocumentFolder itself is kept, read by nothing, and dropped in a later migration.

BEGIN;

-- Hold off category writes while the folders are built from them.
LOCK TABLE "Document" IN SHARE ROW EXCLUSIVE MODE;

CREATE TEMP TABLE client_case ON COMMIT DROP AS
SELECT c.id, COALESCE(c."userId", o."createdById") AS "ownerId"
FROM "Case" c
JOIN "Organization" o ON o.id = c."organizationId" AND o."isPersonal"
JOIN "User" owner ON owner.id = o."createdById" AND owner.role = 'USER';

-- Names the client chose, from their documents. The spelling kept is the earliest document's.
CREATE TEMP TABLE client_name ON COMMIT DROP AS
SELECT DISTINCT ON (d."caseId", lower(btrim(d.category))) d."caseId", btrim(d.category) AS name
FROM "Document" d JOIN client_case cc ON cc.id = d."caseId"
WHERE d."clientCategorySet" AND char_length(btrim(COALESCE(d.category, ''))) BETWEEN 1 AND 255
ORDER BY d."caseId", lower(btrim(d.category)), d."createdAt";

-- Remembered names with no document left in them: folders the client made or emptied.
INSERT INTO client_name ("caseId", name)
SELECT DISTINCT ON (f."caseId", lower(btrim(f.name))) f."caseId", btrim(f.name)
FROM "ClientDocumentFolder" f JOIN client_case cc ON cc.id = f."caseId"
WHERE char_length(btrim(f.name)) BETWEEN 1 AND 255
  AND NOT EXISTS (SELECT 1 FROM "Document" d WHERE d."caseId" = f."caseId" AND lower(btrim(d.category)) = lower(btrim(f.name)))
  AND NOT EXISTS (SELECT 1 FROM client_name n WHERE n."caseId" = f."caseId" AND lower(n.name) = lower(btrim(f.name)))
ORDER BY f."caseId", lower(btrim(f.name)), f.name;

-- 1. A client name the AI already has a top-level folder for (the add_folders backfill, or filing
--    since) becomes the client's: same folder, origin USER.
UPDATE "Folder" f SET origin = 'USER', "updatedAt" = CURRENT_TIMESTAMP
FROM client_name n
WHERE f."caseId" = n."caseId" AND f."parentId" IS NULL AND f.origin = 'AI' AND lower(f.name) = lower(n.name);

-- 2. Client names with no top-level folder yet get a USER folder.
INSERT INTO "Folder" ("id", "name", "origin", "caseId", "createdById", "updatedAt")
SELECT gen_random_uuid()::text, n.name, 'USER', n."caseId", cc."ownerId", CURRENT_TIMESTAMP
FROM client_name n JOIN client_case cc ON cc.id = n."caseId"
WHERE NOT EXISTS (
  SELECT 1 FROM "Folder" f WHERE f."caseId" = n."caseId" AND f."parentId" IS NULL AND lower(f.name) = lower(n.name)
);

-- 3. Categories only the AI set, still without a folder, get an AI folder.
INSERT INTO "Folder" ("id", "name", "origin", "caseId", "createdById", "updatedAt")
SELECT gen_random_uuid()::text, x.name, 'AI', x."caseId", x."ownerId", CURRENT_TIMESTAMP
FROM (
  SELECT DISTINCT ON (d."caseId", lower(btrim(d.category))) d."caseId", btrim(d.category) AS name, cc."ownerId"
  FROM "Document" d JOIN client_case cc ON cc.id = d."caseId"
  WHERE char_length(btrim(COALESCE(d.category, ''))) BETWEEN 1 AND 255
  ORDER BY d."caseId", lower(btrim(d.category)), d."createdAt"
) x
WHERE NOT EXISTS (
  SELECT 1 FROM "Folder" f WHERE f."caseId" = x."caseId" AND f."parentId" IS NULL AND lower(f.name) = lower(x.name)
)
ON CONFLICT DO NOTHING;

-- 4. Every client document with a category, not yet in a folder, goes into the top-level folder of
--    that name (the client's one first, where both exist).
UPDATE "Document" d SET "folderId" = pick.id
FROM (
  SELECT DISTINCT ON (f."caseId", lower(f.name)) f."caseId", lower(f.name) AS lname, f.id
  FROM "Folder" f JOIN client_case cc ON cc.id = f."caseId"
  WHERE f."parentId" IS NULL
  ORDER BY f."caseId", lower(f.name), (f.origin = 'USER') DESC, f."createdAt"
) pick
WHERE d."caseId" = pick."caseId" AND lower(btrim(d.category)) = pick.lname AND d."folderId" IS NULL;

-- 5. Folders now come from Folder: stop copying categories into ClientDocumentFolder.
DROP TRIGGER IF EXISTS remember_document_folder ON "Document";
DROP FUNCTION IF EXISTS remember_client_document_folder();

COMMIT;

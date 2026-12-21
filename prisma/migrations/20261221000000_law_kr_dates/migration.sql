-- KR statutes: 공포일 / 시행일 get their own columns; "dateEnacted" held the 시행일 by mistake.
ALTER TABLE "Law" ADD COLUMN "datePromulgated" TEXT,
ADD COLUMN "dateEffective" TEXT;

-- Null the wrong value and clear the detail marker so each KR statute refills on its next open.
UPDATE "Law"
SET "dateEnacted" = NULL, "detailFetchedAt" = NULL
WHERE "jurisSourceId" LIKE 'kr:law:%';

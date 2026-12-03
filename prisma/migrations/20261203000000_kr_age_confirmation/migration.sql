-- "I am 18 or older" at KR client sign-up. Additive and nullable: no backfill, and code that
-- predates it never reads these columns, so a rollback leaves every existing account working.
ALTER TABLE "User" ADD COLUMN "ageConfirmedAt" TIMESTAMP(3),
ADD COLUMN "ageConfirmationVersion" TEXT;

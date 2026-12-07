CREATE TYPE "AudioOverviewLanguage" AS ENUM ('Korean', 'English');

ALTER TABLE "Case" ADD COLUMN "audioOverviewLanguage" "AudioOverviewLanguage";

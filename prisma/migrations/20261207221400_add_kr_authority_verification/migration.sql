ALTER TYPE "OfficialTextSource" ADD VALUE 'KR_LIBRARY';

ALTER TABLE "CitationCheck" ADD COLUMN "krAuthority" JSONB;
ALTER TABLE "CaseAuthority" ADD COLUMN "krAuthority" JSONB;

-- #928: the region or province a client gave for a case outside the UK site, apart from the town.
ALTER TABLE "Case" ADD COLUMN "region" TEXT;

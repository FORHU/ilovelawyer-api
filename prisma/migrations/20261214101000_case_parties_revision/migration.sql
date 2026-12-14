ALTER TABLE "Case" ADD COLUMN "clientPartiesUpdatedAt" TIMESTAMP(3);
UPDATE "Case" SET "clientPartiesUpdatedAt" = "updatedAt"
WHERE EXISTS (SELECT 1 FROM "Party" WHERE "Party"."caseId" = "Case"."id");

CREATE FUNCTION stamp_case_parties_revision() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND ROW(NEW."caseId", NEW.name, NEW.designation)
        IS NOT DISTINCT FROM ROW(OLD."caseId", OLD.name, OLD.designation) THEN
    RETURN NULL;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    UPDATE "Case" SET "clientPartiesUpdatedAt" = clock_timestamp() AT TIME ZONE 'UTC' WHERE id = NEW."caseId";
  END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD."caseId" <> NEW."caseId") THEN
    UPDATE "Case" SET "clientPartiesUpdatedAt" = clock_timestamp() AT TIME ZONE 'UTC' WHERE id = OLD."caseId";
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER case_parties_revision AFTER INSERT OR DELETE OR UPDATE OF "caseId", name, designation ON "Party"
FOR EACH ROW EXECUTE FUNCTION stamp_case_parties_revision();

ALTER TABLE "Case" ADD COLUMN "clientLocationUpdatedAt" TIMESTAMP(3);

-- Existing locations have no separate edit history. Preserve the last known revision.
UPDATE "Case" SET "clientLocationUpdatedAt" = "updatedAt"
WHERE "jurisdiction" IS NOT NULL OR "ukJurisdiction" IS NOT NULL OR "outsideUk";

CREATE FUNCTION stamp_case_location_revision() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."jurisdiction" IS NOT NULL OR NEW."ukJurisdiction" IS NOT NULL OR NEW."outsideUk" THEN
      NEW."clientLocationUpdatedAt" := clock_timestamp() AT TIME ZONE 'UTC';
    END IF;
  ELSIF ROW(NEW."jurisdiction", NEW."ukJurisdiction", NEW."outsideUk")
        IS DISTINCT FROM ROW(OLD."jurisdiction", OLD."ukJurisdiction", OLD."outsideUk") THEN
    -- An extraction can carry its source message time. Direct case edits use the write time.
    IF NEW."clientLocationUpdatedAt" IS NOT DISTINCT FROM OLD."clientLocationUpdatedAt" THEN
      NEW."clientLocationUpdatedAt" := clock_timestamp() AT TIME ZONE 'UTC';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER case_location_revision
BEFORE INSERT OR UPDATE OF "jurisdiction", "ukJurisdiction", "outsideUk" ON "Case"
FOR EACH ROW EXECUTE FUNCTION stamp_case_location_revision();

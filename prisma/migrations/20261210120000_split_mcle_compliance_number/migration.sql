-- Split "VII-0012345" (or "VII0012345", which the old input filter produced) into period and number. Rows that don't fit, or whose stored period
-- disagrees with the prefix, are left as they are for an admin to check.
UPDATE "LawyerPhRegistration"
SET "mclePeriod" = substring(upper(trim("mcleNumber")) from '^[IVXLCDM]+'),
    "mcleNumber" = substring(trim("mcleNumber") from '[0-9]+$')
WHERE trim("mcleNumber") ~* '^[IVXLCDM]{1,5}-?[0-9]{1,10}$'
  AND (coalesce(trim("mclePeriod"), '') = ''
       OR upper(trim("mclePeriod")) = substring(upper(trim("mcleNumber")) from '^[IVXLCDM]+'));

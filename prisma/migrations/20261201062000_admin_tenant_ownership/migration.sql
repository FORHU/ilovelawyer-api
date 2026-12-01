-- Store the owning market at creation. Actor membership, currency and names
-- cannot reliably attribute historical transactions to a tenant.
BEGIN;
ALTER TABLE "ClientPayment" ADD COLUMN "tenantId" TEXT;
ALTER TABLE "ClientRequest" ADD COLUMN "tenantId" TEXT;
ALTER TABLE "QuotationPayment" ADD COLUMN "tenantId" TEXT;
ALTER TABLE "OrganizationCharge" ADD COLUMN "tenantId" TEXT;
ALTER TABLE "LawyerExit" ADD COLUMN "tenantId" TEXT;
ALTER TABLE "Wallet" ADD COLUMN "tenantId" TEXT;
ALTER TABLE "Feedback" ADD COLUMN "tenantId" TEXT;
ALTER TABLE "AuditEvent" ADD COLUMN "tenantId" TEXT;

CREATE FUNCTION admin_market_for_case(case_id text, allow_current_account boolean)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN c."organizationId" IS NOT NULL THEN o."tenantId"
              WHEN allow_current_account THEN u."tenantId" END
  FROM "Case" c LEFT JOIN "Organization" o ON o.id=c."organizationId"
                LEFT JOIN "User" u ON u.id=c."userId" WHERE c.id=case_id;
$$;

CREATE FUNCTION admin_market_for_record(kind text, r jsonb, is_new boolean)
RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE result text;
BEGIN
  CASE
    WHEN kind IN ('QuotationPayment', 'LawyerExit') OR (kind='OrganizationCharge' AND r->>'requestId' IS NOT NULL) THEN
      SELECT "tenantId" INTO result FROM "ClientRequest" WHERE id=r->>'requestId';
    WHEN kind='Wallet' AND r->>'ownerType'='ORGANIZATION' THEN
      SELECT "tenantId" INTO result FROM "Organization" WHERE id=r->>'ownerId';
    WHEN kind='Wallet' AND is_new THEN
      SELECT "tenantId" INTO result FROM "User" WHERE id=r->>'ownerId';
    WHEN kind IN ('Feedback','ClientPayment','ClientRequest','AuditEvent') AND r->>'caseId' IS NOT NULL THEN
      result := admin_market_for_case(r->>'caseId', is_new);
    WHEN kind IN ('OrganizationCharge','Feedback') AND r->>'organizationId' IS NOT NULL THEN
      SELECT "tenantId" INTO result FROM "Organization" WHERE id=r->>'organizationId';
    WHEN kind='AuditEvent' THEN
      SELECT "tenantId" INTO result FROM "Organization" WHERE id=COALESCE(r->'payload'->>'organizationId', r->'payload'->>'orgId');
    WHEN kind IN ('ClientPayment','Feedback','OrganizationCharge') AND is_new THEN
      SELECT "tenantId" INTO result FROM "User" WHERE id=COALESCE(r->>'userId', r->>'lawyerId');
    ELSE result := NULL;
  END CASE;
  RETURN result;
END;
$$;
CREATE FUNCTION stamp_admin_market() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."tenantId" := admin_market_for_record(TG_TABLE_NAME, to_jsonb(NEW), true);
  RETURN NEW;
END;
$$;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ClientRequest','ClientPayment','QuotationPayment','OrganizationCharge','LawyerExit','Wallet','Feedback','AuditEvent'] LOOP
    EXECUTE format('UPDATE %I r SET "tenantId"=admin_market_for_record(%L,to_jsonb(r),false)
                    WHERE admin_market_for_record(%L,to_jsonb(r),false) IS NOT NULL', t, t, t);
    EXECUTE format('CREATE TRIGGER admin_market_at_creation BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION stamp_admin_market()', t);
    EXECUTE format('CREATE INDEX %I ON %I ("tenantId","createdAt")', t || '_tenantId_createdAt_idx', t);
  END LOOP;
END;
$$;
COMMIT;

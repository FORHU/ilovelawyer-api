-- A wallet has one pooled balance. Display it only when its current owner
-- and every earning's original payment corroborate the same stamped market.
CREATE VIEW "AdminMarketWallet" AS
SELECT w.id, w."tenantId" FROM "Wallet" w
WHERE w."tenantId" IS NOT NULL
  AND ((w."ownerType"='USER' AND EXISTS (SELECT 1 FROM "User" u WHERE u.id=w."ownerId" AND u."tenantId"=w."tenantId"))
    OR (w."ownerType"='ORGANIZATION' AND EXISTS (SELECT 1 FROM "Organization" o WHERE o.id=w."ownerId" AND o."tenantId"=w."tenantId")))
  AND NOT EXISTS (
    SELECT 1 FROM "Earning" e LEFT JOIN "QuotationPayment" p ON p.id=e."paymentId"
    WHERE e."walletId"=w.id AND p."tenantId" IS DISTINCT FROM w."tenantId"
  );

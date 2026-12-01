-- Run after the Admin tenant migrations. Reports counts only. Unattributed
-- rows remain outside the tenant views until evidence establishes their owner.
WITH by_id(source, id, n) AS (
  SELECT 'ClientPayment', "tenantId", count(*) FROM "ClientPayment" GROUP BY 2
  UNION ALL SELECT 'ClientRequest', "tenantId", count(*) FROM "ClientRequest" GROUP BY 2
  UNION ALL SELECT 'QuotationPayment', "tenantId", count(*) FROM "QuotationPayment" GROUP BY 2
  UNION ALL SELECT 'OrganizationCharge', "tenantId", count(*) FROM "OrganizationCharge" GROUP BY 2
  UNION ALL SELECT 'LawyerExit', "tenantId", count(*) FROM "LawyerExit" GROUP BY 2
  UNION ALL SELECT 'Wallet', v."tenantId", count(*) FROM "Wallet" w LEFT JOIN "AdminMarketWallet" v ON v.id=w.id GROUP BY 2
  UNION ALL SELECT 'Feedback', "tenantId", count(*) FROM "Feedback" GROUP BY 2
  UNION ALL SELECT 'AuditEvent', "tenantId", count(*) FROM "AuditEvent" GROUP BY 2
  UNION ALL SELECT 'LlmUsage', "tenantId", count(*) FROM "LlmUsage" GROUP BY 2
), by_site(source, site, n) AS (
  SELECT source, t.code::text, n FROM by_id LEFT JOIN "Tenant" t ON t.id = by_id.id
  UNION ALL SELECT 'SecurityAuditEvent', COALESCE(e."adminTenantCode", h.code), count(*)
    FROM "SecurityAuditEvent" e LEFT JOIN "SecurityAuditHistoricalMarket" h ON h."eventId" = e.id GROUP BY 2
  UNION ALL SELECT 'SupportTicket', "tenantCode", count(*) FROM "SupportTicket" GROUP BY 2
  UNION ALL SELECT 'SupportOutcome', "tenantCode", count(*) FROM "SupportOutcome" GROUP BY 2
)
SELECT sources.source,
       COALESCE(sum(n) FILTER (WHERE site = 'KR'), 0) AS kr,
       COALESCE(sum(n) FILTER (WHERE site = 'PH'), 0) AS ph,
       COALESCE(sum(n) FILTER (WHERE site = 'UK'), 0) AS uk,
       COALESCE(sum(n) FILTER (WHERE site IS NULL OR site NOT IN ('KR','PH','UK')), 0) AS unattributed
FROM (VALUES ('ClientPayment'),('ClientRequest'),('QuotationPayment'),('OrganizationCharge'),
             ('LawyerExit'),('Wallet'),('Feedback'),('AuditEvent'),('LlmUsage'),
             ('SecurityAuditEvent'),('SupportTicket'),('SupportOutcome')) sources(source)
LEFT JOIN by_site USING (source)
GROUP BY sources.source ORDER BY sources.source;

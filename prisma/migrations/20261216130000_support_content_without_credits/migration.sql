-- Chat credits are gone (2026-12-16): the Support Chat's live content still had the credits flows
-- (and the SHOW_CREDITS action the API no longer runs, so an admin couldn't even save a draft).
-- Every site's content was seeded from the bundled seed and those flows were never edited, so this
-- swaps them for the seed's new ones: drops the five credits flows, adds "payments" and "is-it-free",
-- and points the "Credits & payments" menu card at the new flow. It is published as a new version
-- for each site still carrying them, and every draft gets the same change.

CREATE FUNCTION pg_temp.without_credits(content jsonb) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_set(
    jsonb_set(content, '{flows}',
      ((content->'flows') - 'credits-payments' - 'credits-how' - 'credits-ran-out' - 'topup-missing' - 'promo')
        || jsonb_build_object('payments', '{"id":"payments","title":"Payments & refunds","audience":"SIGNED_IN","triggers":[],"relatedFlowIds":[],"startStepId":"start","steps":{"start":{"id":"start","type":"CHOICES","text":"Payments and refunds. What''s the problem?","style":"BUTTONS","options":[{"label":"Do I have to pay anything?","target":{"kind":"FLOW","flowId":"is-it-free"}},{"label":"I want a refund","target":{"kind":"FLOW","flowId":"refund"}},{"label":"A charge looks wrong","target":{"kind":"FLOW","flowId":"disputed-charge"}},{"label":"Paying a lawyer''s quote","target":{"kind":"FLOW","flowId":"pay-quote"}}]}}}'::jsonb, 'is-it-free', '{"id":"is-it-free","title":"Do I have to pay anything?","audience":"SIGNED_IN","triggers":["free","cost","how much","price","pay","credits","chat credits","ran out","top up","topup","buy"],"relatedFlowIds":["refund","pay-quote"],"startStepId":"start","steps":{"start":{"id":"start","type":"MESSAGE","text":"No. Creating a case, chatting with the AI, adding documents and requesting a lawyer are all free. If you hire a lawyer, you agree their fee and pay them directly.","next":{"kind":"STEP","stepId":"help"}},"help":{"id":"help","type":"DID_THAT_HELP"}}}'::jsonb)),
    '{menus,SIGNED_IN}',
    COALESCE((
      SELECT jsonb_agg(CASE WHEN card->>'id' = 'm-credits' THEN '{"id":"m-payments","title":"Payments & refunds","subtitle":"What''s free, refunds, a lawyer''s quote","flowId":"payments","enabled":true}'::jsonb || jsonb_build_object('enabled', COALESCE(card->'enabled', 'true'::jsonb)) ELSE card END ORDER BY i)
      FROM jsonb_array_elements(content->'menus'->'SIGNED_IN') WITH ORDINALITY AS m(card, i)
    ), '[]'::jsonb)
  )
$$;

CREATE FUNCTION pg_temp.has_credits(content jsonb) RETURNS boolean LANGUAGE sql AS $$
  SELECT (content->'flows') ?| ARRAY['credits-payments', 'credits-how', 'credits-ran-out', 'topup-missing', 'promo']
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(content->'menus'->'SIGNED_IN') card WHERE card->>'id' = 'm-credits')
$$;

CREATE TEMP TABLE latest_support_content AS
SELECT DISTINCT ON ("tenantCode") "tenantCode", "version", "content"
FROM "TenantSupportContentVersion"
ORDER BY "tenantCode", "version" DESC;

-- A draft that matched what was published stays matching, based on the new version.
UPDATE "SupportContentDraft" d
SET "content" = pg_temp.without_credits(d."content"),
    "basedOnVersion" = CASE WHEN d."content" = l."content" AND pg_temp.has_credits(l."content") THEN l."version" + 1 ELSE d."basedOnVersion" END,
    "updatedAt" = CURRENT_TIMESTAMP
FROM latest_support_content l
WHERE d."id" = 'tenant:' || l."tenantCode" AND pg_temp.has_credits(d."content");

UPDATE "SupportContentDraft" d
SET "content" = pg_temp.without_credits(d."content"), "updatedAt" = CURRENT_TIMESTAMP
WHERE d."id" NOT LIKE 'tenant:%' AND pg_temp.has_credits(d."content");

INSERT INTO "TenantSupportContentVersion" ("id", "tenantCode", "version", "content", "publishedById", "publishedAt")
SELECT gen_random_uuid()::text, l."tenantCode", l."version" + 1, pg_temp.without_credits(l."content"), NULL, CURRENT_TIMESTAMP
FROM latest_support_content l
WHERE pg_temp.has_credits(l."content");

DROP TABLE latest_support_content;

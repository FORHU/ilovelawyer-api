import { openField, sealField } from "./field-crypto";
import logger from "./logger";
import { parseConfidencePayload, type ConfidencePayload } from "./response-parser";
import { isTenantCode, type TenantCode } from "../types/tenant-code";

/** The tenants Confidence view is on for: CONFIDENCE_VIEW_TENANTS ("PH,UK"), or null (unset or
 * blank) for every tenant. */
function confidenceViewTenants(): Set<TenantCode> | null {
  const raw = (process.env.CONFIDENCE_VIEW_TENANTS ?? "").trim();
  if (!raw) return null;
  return new Set(
    raw
      .split(",")
      .map((t) => t.trim().toUpperCase())
      .filter(isTenantCode),
  );
}

/** Confidence view (docs/plans/confidence-view-integration.md). Off unless
 * CONFIDENCE_VIEW_ENABLED=true — see .env.example. With a tenant, also on only when
 * CONFIDENCE_VIEW_TENANTS lists it (unset means every tenant, today's behaviour): one deploy
 * serves several tenants, so KR can stay off while PH and UK are on. Read per call so a test can
 * flip it. */
export function confidenceViewEnabled(tenantCode?: TenantCode): boolean {
  if (process.env.CONFIDENCE_VIEW_ENABLED !== "true") return false;
  if (!tenantCode) return true;
  const tenants = confidenceViewTenants();
  return tenants === null || tenants.has(tenantCode);
}

/** The tenant a confidence payload belongs to, from the persona chat-wonder wrote it for. */
const TENANT_BY_PERSONA: Record<string, TenantCode> = { legal: "PH", legal_uk: "UK", legal_kr: "KR" };

/** confidenceViewEnabled for a saved payload, by its persona — the message list has no tenant to
 * hand, so a payload saved while KR was on stays hidden once KR is switched off again. */
export function confidenceViewEnabledForPersona(persona: string): boolean {
  const tenant = TENANT_BY_PERSONA[persona];
  return tenant ? confidenceViewEnabled(tenant) : false;
}

export const CONFIDENCE_PAYLOAD = "MessageConfidence.payload";

/** The payload as stored: JSON, sealed like Message.content (its spans quote the answer verbatim,
 * so leaving them plain would undo FIELD_ENCRYPTION_ENABLED for that text). */
export function sealConfidencePayload(payload: ConfidencePayload): string {
  return sealField(JSON.stringify(payload), CONFIDENCE_PAYLOAD, true) as string;
}

/** The stored payload opened and re-validated, or null when it can't be opened or no longer
 * parses — the message itself still loads, it just shows no Confidence view. */
export function openConfidencePayload(stored: string | null | undefined): ConfidencePayload | null {
  if (!stored) return null;
  const opened = openField(stored, CONFIDENCE_PAYLOAD);
  if (opened === null) return null;
  try {
    return parseConfidencePayload(JSON.parse(opened)) ?? null;
  } catch (err) {
    logger.warn("Confidence payload could not be parsed; leaving it out", { err });
    return null;
  }
}

/** Points citation spans at the links as SAVED. rewriteLegalCitationLinks swaps chat-wonder's
 * external hrefs for Library hrefs (or strips unresolved links to plain text); a span whose link
 * was stripped is dropped, since there's no link left for it to style. Without a map (nothing was
 * rewritten), spans are kept as they are. */
export function remapConfidenceCitations(
  payload: ConfidencePayload,
  hrefMap: Map<string, string | null> | undefined,
): ConfidencePayload {
  if (!hrefMap || hrefMap.size === 0) return payload;
  const spans = payload.spans.flatMap((span) => {
    if (span.source !== "citation" || !span.ref) return [span];
    if (!hrefMap.has(span.ref)) return [span];
    const mapped = hrefMap.get(span.ref);
    return mapped ? [{ ...span, ref: mapped }] : [];
  });
  return { ...payload, spans };
}

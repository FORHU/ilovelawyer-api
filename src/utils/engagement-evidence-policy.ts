import { CLIENT_REQUEST_DIRECT_CONSENT_VERSION } from "../constants/client-request.constants";
import { isKrConsultationVersion } from "../markets/kr/consultation";

function enabledFor(value: string | undefined, tenant: string) {
  return (tenant === "KR" || tenant === "UK") && !!value?.split(",").some(code => code.trim() === tenant);
}

export function studioOutlookEnabled(tenant: string) {
  return enabledFor(process.env.ENGAGEMENT_STUDIO_OUTLOOK_TENANTS, tenant);
}

export function clientEvidenceWithdrawalEnabled(tenant: string) {
  return enabledFor(process.env.ENGAGEMENT_EVIDENCE_WITHDRAWAL_TENANTS, tenant);
}

export function supportsExplicitEvidence(tenant: string, consentVersion: string, selectiveDisclosure: boolean) {
  if (tenant === "KR") return isKrConsultationVersion(consentVersion);
  return tenant === "UK" && selectiveDisclosure && consentVersion === `${CLIENT_REQUEST_DIRECT_CONSENT_VERSION}-selective-v2`;
}

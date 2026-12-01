import { ConsentPurpose } from "@prisma/client";
import { TERMS_VERSION } from "./auth.constants";

/** The purposes the product acts on, in the order they are listed. ANALYTICS and MARKETING stay in
 * the database enum (removing enum values needs a migration) but nothing in the system uses them,
 * so they are not listed, cannot be set, and have no version. Add a purpose here, with a version,
 * in the same change that adds the code that needs it. */
export const ACTIVE_CONSENT_PURPOSES: readonly ConsentPurpose[] = ["TERMS_OF_SERVICE", "AI_PROCESSING", "SENSITIVE_INFO", "EMAIL_IMPORT", "OVERSEAS_TRANSFER_AI"];

/** Version of the policy text behind each purpose a user can answer for. Bump one when its text
 * materially changes, so an old answer can be told apart from one given to the current text.
 * Terms of Service reads TERMS_VERSION and is answered at signup, not here. */
export const CONSENT_VERSIONS: Partial<Record<ConsentPurpose, string>> = {
  TERMS_OF_SERVICE: TERMS_VERSION,
  AI_PROCESSING: "2026-10",
  // The text in ilovelawyer-client's EmailImportConsent (EMAIL_IMPORT_CONSENT_POINTS).
  EMAIL_IMPORT: "2026-11",
  // The client app's separate consent step for sensitive information (ilovelawyer-client#173).
  SENSITIVE_INFO: "2026-11",
};

/** Keep legacy versions valid until the text changes on that site. */
export const SITE_CONSENT_VERSIONS = {
  UK: { ...CONSENT_VERSIONS }, PH: { ...CONSENT_VERSIONS }, KR: { ...CONSENT_VERSIONS, SENSITIVE_INFO: "kr-sensitive-2026-12-v1", OVERSEAS_TRANSFER_AI: "kr-ai-transfer-2026-12-v1" },
};

/** What a purpose allows for someone who has never answered it. AI processing is on by default:
 * the Terms of Service say so and agreeing to them is the consent, so only an explicit withdrawal
 * blocks it. Terms of Service has no answer to withdraw here, so it is always allowed. A purpose
 * not listed here is blocked. */
export const CONSENT_WHEN_UNANSWERED: Partial<Record<ConsentPurpose, "allowed" | "blocked">> = {
  TERMS_OF_SERVICE: "allowed",
  AI_PROCESSING: "allowed",
  // Reading someone's inbox is never assumed: the client agrees before connecting Gmail.
  EMAIL_IMPORT: "blocked",
  // What a client tells us about their case often includes sensitive information (health, criminal
  // records): PIPA Art. 23, UK GDPR Art. 9 and the Philippine DPA need a separate, explicit yes
  // before the AI reads it, so it is never assumed. Only client accounts are asked (ConsentSvc.mayRunAi).
  SENSITIVE_INFO: "blocked",
  OVERSEAS_TRANSFER_AI: "blocked",
};

/** Purposes a user may grant or withdraw through the consent endpoint. Terms of Service is
 * excluded: withdrawing it means closing the account, which has its own flow. */
export const SELF_SERVICE_CONSENT_PURPOSES: readonly ConsentPurpose[] = ["AI_PROCESSING", "SENSITIVE_INFO", "EMAIL_IMPORT", "OVERSEAS_TRANSFER_AI"];

/** Where an answer was given, stored with it. "gmail" is the client app's Gmail connect step
 * (agreeing) or its Disconnect (withdrawing). "case_step" is the client app's sensitive-information
 * step, shown before a client's first case message or upload. */
export const CONSENT_SOURCES = ["settings", "first_login", "trial", "gmail", "case_step"] as const;
export type ConsentSource = (typeof CONSENT_SOURCES)[number];

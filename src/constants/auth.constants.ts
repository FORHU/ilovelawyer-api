import type { TenantCode } from "../types/tenant-code";

export const BCRYPT_SALT_ROUNDS = 10;
export const OTP_EXPIRY_MS = 60 * 60 * 1000; // 1 hour — password-reset token

// Signup email verification — shorter-lived than the password-reset token above
// since it's meant to be entered immediately in the same browser session.
export const EMAIL_VERIFICATION_CODE_LENGTH = 6;
export const EMAIL_VERIFICATION_EXPIRY_MS = 3 * 60 * 1000; // 3 minutes
// Same as the expiry: a new code can be asked for only once the last one has expired.
// ilovelawyer-app and ilovelawyer-client count down the same 3 minutes (RESEND_COOLDOWN_SECONDS).
export const EMAIL_VERIFICATION_RESEND_COOLDOWN_MS = EMAIL_VERIFICATION_EXPIRY_MS;

// The client app's sign-in by email code (B3): same length and attempt cap as the sign-up code,
// a little longer to live, since the client may be switching to their mail app to read it.
export const SIGN_IN_CODE_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
export const SIGN_IN_CODE_RESEND_COOLDOWN_MS = 60 * 1000;
export const SIGN_IN_CODE_MAX_ATTEMPTS = 5;
export const EMAIL_VERIFICATION_MAX_ATTEMPTS = 5;

// Login-link token sent in the admin-approval email — longer-lived than the password-reset
// token since approval isn't something the user is actively waiting on the way a reset is.
export const LOGIN_LINK_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// Stamped on User.termsVersion when a signup (password or first-time Google) accepts the
// Terms of Service. Bump this whenever the Terms text in ilovelawyer-app's
// locales/*/term.json materially changes, so a later re-acceptance prompt can tell which
// version each account agreed to.
export const TERMS_VERSION = "2026-10";

// The client app's (ilovelawyer-client, USER accounts) own Terms, versioned independently of the
// lawyer Terms above. Bump this whenever ilovelawyer-client/src/lib/auth/terms.ts materially changes.
export const CLIENT_TERMS_VERSION = "client-2026-12-free-ai-chat";

/** The site a client account (USER) is opened in when the request doesn't come from one site's own
 * client host (utils/tenant-host.ts CLIENT_HOST_TENANT_MAP): localhost:3004, client-local, and the
 * single domain the client app had before it had one host per site. Every client account was
 * opened in the UK until then, so those hosts stay the UK site. The client app's DEFAULT_SITE. */
export const DEFAULT_CLIENT_TENANT_CODE: TenantCode = "UK";

/** How a site's name reads in a client-facing message ("This account is on the Korea site"). */
export const CLIENT_SITE_NAMES: Record<TenantCode, string> = { UK: "UK", PH: "Philippines", KR: "Korea" };

/** Sites whose new lawyers wait for their Lawyer Application's approval before choosing a plan
 * (verify before plan, PlanGateSvc): there the application is the bar check. */
export const VERIFY_BEFORE_PLAN_TENANTS: ReadonlySet<TenantCode> = new Set(["UK", "KR"]);

/** The Terms version an account of `role` agrees to: the client Terms for USER, the lawyer Terms
 * for everyone else. */
const SITE_TERMS = {
  UK: { client: CLIENT_TERMS_VERSION, lawyer: TERMS_VERSION },
  PH: { client: CLIENT_TERMS_VERSION, lawyer: TERMS_VERSION },
  KR: { client: "kr-client-2026-12.1", lawyer: TERMS_VERSION },
};

export function termsVersionFor(role: string, site?: TenantCode | null): string {
  const versions = SITE_TERMS[site ?? DEFAULT_CLIENT_TENANT_CODE];
  return role === "USER" ? versions.client : versions.lawyer;
}

/** Stamped on User.ageConfirmationVersion with ageConfirmedAt when a KR client ticks "I am 18 or
 * older" at sign-up. Placeholder until the final T12 wording (Hana pack D08) lands in
 * ilovelawyer-client: bump it whenever that sentence materially changes. */
export const AGE_CONFIRMATION_VERSION = "kr-t12-draft";

/** Sites whose new client (USER) accounts must confirm they are 18 or older at sign-up. A client
 * that confirms on another site has it recorded all the same (AuthSvc.ageConfirmationVersionFor). */
const AGE_CONFIRMATION_SITES: ReadonlySet<TenantCode> = new Set(["KR"]);

/** Whether a new account of `role` opened on `site` must send the 18+ confirmation. */
export function requiresAgeConfirmation(role: string, site?: TenantCode | null): boolean {
  return role === "USER" && !!site && AGE_CONFIRMATION_SITES.has(site);
}

/** Set a version only once the corresponding public notice has been published. */
export function publishedNoticeVersion(role: string, site?: TenantCode | null): string | null {
  if (!site || (role !== "USER" && role !== "LAWYER")) return null;
  const audience = role === "USER" ? "CLIENT" : "LAWYER";
  return process.env[`PRIVACY_NOTICE_VERSION_${site}_${audience}`]?.trim() || null;
}

// How many times createGoogleUser retries a username collision (Prisma P2002 on `username`)
// with a fresh numeric suffix before giving up.
export const GOOGLE_USERNAME_MAX_ATTEMPTS = 5;

// Avatar images (upload, and the Google profile photo copied at Google signup): JPEG, PNG or
// WebP up to this size. The Google copy is requested at GOOGLE_PHOTO_SIZE_PX square.
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const GOOGLE_PHOTO_SIZE_PX = 256;
export const GOOGLE_PHOTO_FETCH_TIMEOUT_MS = 5_000;

// How long a Google signup waits for the profile-photo copy before responding, so the new
// user's first screen already shows it. Longer than this, it finishes in the background.
export const GOOGLE_PHOTO_SIGNUP_WAIT_MS = 3_000;

// Length of the Google Calendar copy of an appointment that has no end time.
export const GOOGLE_CALENDAR_DEFAULT_EVENT_MINUTES = 60;

// Two-way Google Calendar sync (GoogleCalendarSyncQueue / GoogleCalendarPullSvc): how often each
// connected user's calendar is checked for changes, and the most pages (250 events each) one
// check reads before continuing on the next poll.
export const GOOGLE_CALENDAR_POLL_INTERVAL_MS = 2 * 60 * 1000;
export const GOOGLE_CALENDAR_PULL_MAX_PAGES = 20;

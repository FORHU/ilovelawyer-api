import { KR_CONSULTATION_VERSION } from "../markets/kr/consultation";
import { UK_WORDING } from "./request-wording/uk";
import { PH_WORDING } from "./request-wording/ph";
import { KR_WORDING } from "./request-wording/kr";

/**
 * What a client agrees to when asking for a lawyer (POST /api/client/lawyer-requests). A request goes
 * to one lawyer the client chose, in three stages (a summary, then the names to check for a conflict,
 * then the whole case once the lawyer approves), with no quote and no fee through ilovelawyer.
 * The texts and their versions live in request-wording/ (uk.ts, ph.ts, kr.ts), one file per market,
 * all DRAFT and NOT APPROVED (UK needs a solicitor's review, PH counsel's, KR Korean counsel's).
 * Bump a version whenever its text changes: a client who agreed to an older version is asked again
 * (CONSENT_VERSION_STALE).
 */
/** Several lawyers on one request: how many can join it at once (ClientRequestClaimRepo.claim). */
export const CLIENT_REQUEST_MAX_LAWYERS = 3;

/** How long the client has to pick a quote, from the first quote, before the request expires. */
export const CLIENT_REQUEST_PICK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

// What hiring a lawyer hands over, shown with a quote that already exists and on its payment screen
// (CLIENT_REQUEST_SHARING_NOTICE, #922). DRAFT wording (Wren, Tala): sharing starts when the lawyer
// approves the case, not when a quote is paid.
export const WHAT_HIRING_SHARES = "Once they approve your case, they can read your case, its documents and your chat with the AI. Either of you can end this at any time.";
export const LAWYER_KEEPS_COPY = "The lawyer may keep a copy of your case afterwards, as solicitors are required to keep their files.";

/** Shown with every quote that already exists, and on its payment screen. */
export const CLIENT_REQUEST_SHARING_NOTICE = `${WHAT_HIRING_SHARES} ${LAWYER_KEEPS_COPY}`;

/** A request to one lawyer by name: how long only they are offered it. Then it expires: it never goes
 * to other lawyers, and the client asks another. */
export const CLIENT_REQUEST_DIRECT_WINDOW_MS = 24 * 60 * 60 * 1000;

/** What a UK client agrees to when asking one lawyer by name (Wren's draft, request-wording/uk.ts). */
export const CLIENT_REQUEST_DIRECT_CONSENT_VERSION = UK_WORDING.directConsent.version;
export const CLIENT_REQUEST_DIRECT_CONSENT_TEXT = UK_WORDING.directConsent.text;

/** The consent for a request with no lawyer named. Such a request is refused (400 LAWYER_REQUIRED), so
 * nobody agrees to this; it is the same text as above, so that no out-of-date wording is left to read. */
export const CLIENT_REQUEST_CONSENT_VERSION = CLIENT_REQUEST_DIRECT_CONSENT_VERSION;
export const CLIENT_REQUEST_CONSENT_TEXT = CLIENT_REQUEST_DIRECT_CONSENT_TEXT;

/** How the platform is paid, shown on every quote and acknowledged to accept one. DRAFT wording,
 * pending the same review as the consent text (#846): the client pays the lawyer's quote through
 * ilovelawyer, nothing more; ilovelawyer's fee is deducted from what the lawyer receives. */
export const CLIENT_REQUEST_REFERRAL_DISCLOSURE =
  "You pay the solicitor directly. ilovelawyer does not collect or share their fee.";

/**
 * The KR site's wording: what a KR client agrees to and is shown, in Korean, for KR lawyers. Its own
 * versions (a KR client records one of these, never a UK one), bumped whenever the Korean changes.
 * DRAFT pending review by Korean counsel, together with the referral model itself (변호사법 제34조).
 */
export const KR_WHAT_HIRING_SHARES = "선임된 변호사는 사건, 서류, AI와의 채팅 내용을 볼 수 있습니다. 양측 모두 언제든지 의뢰를 종료할 수 있습니다.";
export const KR_LAWYER_KEEPS_COPY = "변호사는 관련 법령에 따라 의뢰가 끝난 후에도 사건 기록의 사본을 보관할 수 있습니다.";
export const KR_CLIENT_REQUEST_SHARING_NOTICE = `${KR_WHAT_HIRING_SHARES} ${KR_LAWYER_KEEPS_COPY}`;

/** What a KR client agrees to when asking one lawyer by name (Hana's draft, request-wording/kr.ts). */
export const KR_CLIENT_REQUEST_DIRECT_CONSENT_VERSION = KR_WORDING.directConsent.version;
export const KR_CLIENT_REQUEST_DIRECT_CONSENT_TEXT = KR_WORDING.directConsent.text;
/** As for the UK: a request with no lawyer is refused, so this is the same text. */
export const KR_CLIENT_REQUEST_CONSENT_VERSION = KR_CLIENT_REQUEST_DIRECT_CONSENT_VERSION;
export const KR_CLIENT_REQUEST_CONSENT_TEXT = KR_CLIENT_REQUEST_DIRECT_CONSENT_TEXT;

// KR clients pay the lawyer directly (paysLawyerDirectly): nothing is paid through ilovelawyer.
export const KR_CLIENT_REQUEST_REFERRAL_DISCLOSURE =
  "변호사 보수는 변호사와 직접 협의해 지급합니다. ilovelawyer는 보수를 대신 받지 않으며 수수료도 받지 않습니다.";

/** Sites where the client pays the hired lawyer directly (FORHU/ilovelawyer-api#695): accepting a
 * quote engages the lawyer at once, nothing is paid through ilovelawyer, and no fee is taken. */
const PAYS_LAWYER_DIRECTLY_SITES: ReadonlySet<string> = new Set(["UK", "PH", "KR"]);

export function paysLawyerDirectly(site: string | null | undefined): boolean {
  return !!site && PAYS_LAWYER_DIRECTLY_SITES.has(site);
}

/** What a client on `site` agrees to and is shown about asking for a lawyer: KR's Korean, PH's own, or
 * the UK's. `referralDisclosure` and `sharingNotice` only go with a quote that already exists (the old
 * paid tail), and are left as they were for UK and KR until that tail is deleted (R-10a). */
export function requestWordingFor(site: string) {
  if (site === "KR") {
    return {
      consent: { version: KR_CLIENT_REQUEST_CONSENT_VERSION, consentText: KR_CLIENT_REQUEST_CONSENT_TEXT },
      directConsent: { version: KR_CLIENT_REQUEST_DIRECT_CONSENT_VERSION, consentText: KR_CLIENT_REQUEST_DIRECT_CONSENT_TEXT },
      referralDisclosure: KR_CLIENT_REQUEST_REFERRAL_DISCLOSURE,
      sharingNotice: KR_CLIENT_REQUEST_SHARING_NOTICE,
    };
  }
  if (site === "PH") {
    const own = PH_WORDING.directConsent;
    return {
      consent: { version: own.version, consentText: own.text },
      directConsent: { version: own.version, consentText: own.text },
      referralDisclosure: PH_WORDING.quoteNotices!.referralDisclosure,
      sharingNotice: PH_WORDING.quoteNotices!.sharingNotice,
    };
  }
  return {
    consent: { version: CLIENT_REQUEST_CONSENT_VERSION, consentText: CLIENT_REQUEST_CONSENT_TEXT },
    directConsent: { version: CLIENT_REQUEST_DIRECT_CONSENT_VERSION, consentText: CLIENT_REQUEST_DIRECT_CONSENT_TEXT },
    referralDisclosure: CLIENT_REQUEST_REFERRAL_DISCLOSURE,
    sharingNotice: CLIENT_REQUEST_SHARING_NOTICE,
  };
}

/** Both list and detail have the stored consent and quotations. The cutover job clears
 * quotedAt when it withdraws a named quote and keeps that lawyer's hold open for approval. */
export function requestWorkflow(site: string | null | undefined, row: {
  consentVersion: string; requestedOnly: boolean;
  claims: { quotedAt: Date | null; quotation: { status: string } | null }[];
}) {
  if (row.consentVersion === KR_CONSULTATION_VERSION) return "KR_DIRECT";
  if (site !== "UK" || !row.requestedOnly) return "LEGACY";
  const movedToApproval = row.claims.some(c => c.quotation?.status === "WITHDRAWN" && c.quotedAt === null);
  return row.consentVersion === CLIENT_REQUEST_DIRECT_CONSENT_VERSION || movedToApproval ? "DIRECT" : "LEGACY";
}

export const CLIENT_REQUEST_NOTE_MAX_LENGTH = 1000;

/** A lawyer's quote (#512): the message to the client, and the most it can ask (£100,000, in pence). */
export const CLIENT_REQUEST_QUOTE_MESSAGE_MAX_LENGTH = 2000;
export const CLIENT_REQUEST_QUOTE_MAX_MINOR = 10_000_000;

/** The largest quote per currency, to catch a typo like an extra zero: £100,000 on UK, and about the
 * same in won on KR (₩200,000,000; won has no minor unit). Validation lets the largest through and
 * the service checks the quote's own currency (quoteMaxMinorOf). */
const QUOTE_MAX_MINOR_BY_CURRENCY: Record<string, number> = { GBP: CLIENT_REQUEST_QUOTE_MAX_MINOR, KRW: 200_000_000 };
export const CLIENT_REQUEST_QUOTE_MAX_MINOR_ANY = Math.max(...Object.values(QUOTE_MAX_MINOR_BY_CURRENCY));

export function quoteMaxMinorOf(currency: string): number {
  return QUOTE_MAX_MINOR_BY_CURRENCY[currency] ?? CLIENT_REQUEST_QUOTE_MAX_MINOR;
}

/** The currencies a client request is quoted and paid in, one per site that has requests. */
export const CLIENT_REQUEST_CURRENCIES = ["GBP", "KRW"] as const;
/** A lawyer's note when releasing a request (#512). Kept on the claim only. */
export const CLIENT_REQUEST_RELEASE_NOTE_MAX_LENGTH = 500;
/** A lawyer's note when passing on a request. Read by ilovelawyer staff only. */
export const CLIENT_REQUEST_PASS_NOTE_MAX_LENGTH = 500;

/** How long a confirmed client waits on a lawyer's failing introduction fee before the request goes
 * back to other lawyers (#933, ClientRequestSweepQueue): from when the client confirmed. */
export const CLIENT_REQUEST_UNPAID_FEE_HOURS = 48;

/** How long the client has to answer the lawyer's "the work is finished" before the engagement closes
 * by itself (EngagementCompletionSvc, ClientRequestSweepQueue): from when the lawyer asked. */
export const ENGAGEMENT_COMPLETION_CONFIRM_DAYS = 7;
/** The client's reason when they say the work isn't finished, shown to the lawyer. */
export const ENGAGEMENT_COMPLETION_DECLINE_MAX_LENGTH = 1000;

/** A client who has a request in one of these can't delete their account (UsersSvc.requestDeletion,
 * 409 OPEN_LAWYER_REQUESTS): a lawyer is still working on it, may hold the client's case, or the
 * client is part-way to hiring one. CLOSED, EXPIRED and WITHDRAWN don't block. */
export const DELETION_BLOCKING_REQUEST_STATUSES = ["REQUESTED", "ROUTED", "CLAIMED", "QUOTED", "CONFIRMED", "ENGAGED"] as const;

/**
 * The words people read about a client request, one file per market (uk.ts, ph.ts, kr.ts), so a
 * lawyer, a counsel or a translator can replace one file without reading the code around it.
 * Nothing in uk.ts, ph.ts or kr.ts imports another market's file; index.ts picks one by site code.
 *
 * EVERYTHING HERE IS DRAFT. Not approved by Joel. UK needs a solicitor's review, PH counsel's, and
 * the Korean text Korean counsel's (Hana's drafts). Where a string is not from a drafted text it
 * says "PLACEHOLDER" next to it: nobody has written that one yet.
 *
 * Strings use {name} placeholders, filled by fill().
 */
export interface RemovalNoticeWording {
  /** Sent once to the lawyer whose quote the one-off job withdrew. */
  lawyer: {
    subject: string;
    heading: string;
    /** The request was sent to this lawyer alone: they can still approve it. {ref} {until} */
    direct: string;
    /** The request had several lawyers on it: nothing more for the lawyer to do. {ref} */
    other: string;
    button: string;
  };
  /** Sent once to the client whose request had a quote. */
  client: {
    subject: string;
    heading: string;
    /** Their lawyer can still approve the case. */
    direct: string;
    /** Several lawyers were on it: the request will close, they pick one lawyer. */
    other: string;
    button: string;
  };
}

export interface RequestWording {
  removalNotice: RemovalNoticeWording;

  /** Email text to the lawyer the client chose, when the request reaches them. {area} {jurisdiction} {urgency} {closes} */
  announceNamed: string;
  /** The "yours to accept until" paragraph of the same email as HTML (client-request-new.mjml). {closes}
   * KR sends text only, so its paragraph is unused. */
  announceNamedParagraph: string;

  /** The email 2 hours before the lawyer's hold ends: subject, text ({ends}) and the HTML paragraph. */
  reminder: { subject: string; text: string; paragraph: string };

  /** The bell to the lawyer when their hold ran out without an approval. */
  holdLapsed: { title: string; message: string };
  /** The bell to a lawyer still on a request when it expires. PLACEHOLDER in every market: no draft exists. */
  requestClosedForLawyer: { title: string; message: string };

  /** The client's email when the request closes with nobody having taken it on. */
  clientExpired: { heading: string; reason: string };
  /** The same, for an old request that went to several lawyers (the client never chose one). PLACEHOLDER: no draft exists. */
  clientExpiredBroadcast: { heading: string; reason: string };

  /** The client's bell and email when the lawyer approves. {lawyer} */
  approved: { heading: string; message: string };

  /**
   * What a client agrees to before asking one lawyer by name: the three stages of sharing (a summary,
   * then the names to check for a conflict, then the whole case once the lawyer approves), one lawyer,
   * no fee through ilovelawyer, and the client chooses. `version` changes whenever `text` does: a client
   * who agreed to an older one is asked again (CONSENT_VERSION_STALE). Paragraphs are joined by a blank line.
   */
  directConsent: { version: string; text: string };

  /** PH only: the fee line and the sharing notice shown with a quote that already exists. UK and KR keep
   * theirs in client-request.constants.ts, because the old paid tail still shows them. */
  quoteNotices?: { referralDisclosure: string; sharingNotice: string };
}

/** Replaces each {name} with its value; a name with no value is left as it is, so a typo shows. */
export function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => (name in values ? values[name]! : whole));
}

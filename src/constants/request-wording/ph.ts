import type { RequestWording } from "./types";

/** PH wording (English, "lawyer"). DRAFT, needs PH counsel's review (Tala). PH client requests are
 * closed (CLIENT_REQUESTS_OPEN_TENANTS), so nobody on PH receives these until Joel opens it. */
export const PH_WORDING: RequestWording = {
  removalNotice: {
    // PLACEHOLDER: no draft exists for these two notices yet. Tala to write; Pixel's stand-in only.
    lawyer: {
      subject: "Your quote on a client request has been withdrawn",
      heading: "Your quote has been withdrawn",
      direct:
        "ilovelawyer no longer uses quotes, so your quote on request {ref} has been withdrawn. Nothing is owed or paid. The client asked for you, so you can still approve the case until {until}: check for a conflict, then approve.",
      other: "ilovelawyer no longer uses quotes, so your quote on request {ref} has been withdrawn. Nothing is owed or paid, and there is nothing more for you to do.",
      button: "Open your client requests",
    },
    client: {
      subject: "A lawyer's quote on your request is no longer open",
      heading: "The quote on your request has ended",
      direct: "ilovelawyer no longer uses quotes, so the quote on your request has been withdrawn. Nothing was charged. Your lawyer can still approve your case: there is nothing you need to do.",
      other:
        "ilovelawyer no longer uses quotes, so the quote on your request has been withdrawn, and the request will close. Nothing was charged. You can ask one lawyer you choose from the directory.",
      button: "Go to your case",
    },
  },

  // From Tala's 2026-11-29 draft (tala/2026-11-29-e2e-ph-requirements.md, sections 5.3 and 5.4), except where marked.
  announceNamed:
    "A client asked for you: {area}, {jurisdiction}. Urgency: {urgency}. Yours to accept until {closes}. If you don't, the request ends and the client can ask another lawyer.",
  announceNamedParagraph:
    "It's yours to accept until {closes}. If you pass or don't answer, the request ends. Once you accept, you have 24 hours to check for a conflict and approve it.",
  reminder: {
    subject: "Your hold on a client request ends in 2 hours",
    text: "Your 24-hour hold on a client request ends at {ends}. Approve the case before then, or the request ends.",
    paragraph: "Approve the case before then, or the request ends and you won't see it again.",
  },
  holdLapsed: {
    // Tala gave the message only; the title is Pixel's, in step with the UK one.
    title: "A client request closed",
    message: "The 24 hours ran out before you approved the case, so the request has ended.",
  },
  // PLACEHOLDER: not in any draft. Tala to write.
  requestClosedForLawyer: {
    title: "A client request closed",
    message: "The request closed before it was approved, so you can no longer see it.",
  },
  clientExpired: {
    heading: "Your lawyer request has closed",
    reason: "The lawyer you asked didn't accept your request within 24 hours, so it has closed. Your case is still here.",
  },
  // PLACEHOLDER: no draft exists for an old request that went to several lawyers. Tala to write; Pixel's stand-in only.
  clientExpiredBroadcast: {
    heading: "Your lawyer request has closed",
    reason: "No lawyer accepted your request in time, so it has closed. Your case is still here.",
  },
  approved: {
    heading: "Your lawyer approved your case",
    message:
      "{lawyer} checked for conflicts and approved your case. They can now read your case, its documents and your chat with the AI. You and {lawyer} agree any fee between yourselves; ilovelawyer does not take part in it.",
  },

  // Tala's consent text, section 5.2. DRAFT, NOT APPROVED. Needs PH counsel's review. "[...]" marks what
  // she left open: the Privacy Notice link and the DPO's email (PH-X03). Not for use until PH opens.
  directConsent: {
    version: "ph-2026-11-29-direct-draft-1",
    text: [
      "We'll share an anonymised summary of your case with the lawyer you chose, and only them. It leaves out names and documents.",
      "If they accept, they'll see the names of the people and organisations in your case. This is only to check for a conflict of interest. They have 24 hours to decide. If they find a conflict, say no, or don't answer, your request ends and nothing more is shared. You can ask another lawyer.",
      "The lawyer then decides whether to approve your case. Only once they approve can they read your case, its documents and your chat with the AI. You or the lawyer can end this at any time.",
      "ilovelawyer does not collect the lawyer's fee or take any part of it. You agree any fee with the lawyer yourself.",
      "The lawyer may keep a copy of your case afterwards, as the rules for lawyers require.",
      "We handle this information under the Data Privacy Act of 2012. Read our Privacy Notice [link]. You can withdraw this consent at any time by contacting our Data Protection Officer at [DPO email - to fill].",
    ].join("\n\n"),
  },

  // Tala 5.3: PH's own lines, so PH never shows the UK's "solicitors" or its fee line.
  quoteNotices: {
    referralDisclosure: "ilovelawyer does not collect the lawyer's fee or take any part of it. You agree any fee with the lawyer yourself.",
    sharingNotice:
      "Once they approve your case, they can read your case, its documents and your chat with the AI. Either of you can end this at any time. The lawyer may keep a copy of your case afterwards, as the rules for lawyers require.",
  },
};

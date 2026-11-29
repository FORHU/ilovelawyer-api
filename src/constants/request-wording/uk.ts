import type { RequestWording } from "./types";

/** UK wording (English, "solicitor"). DRAFT, needs a UK solicitor's review (Wren). */
export const UK_WORDING: RequestWording = {
  removalNotice: {
    // PLACEHOLDER: no draft exists for these two notices yet. Wren to write; Pixel's stand-in only.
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

  // From Wren's 2026-11-29 draft (wren/2026-11-29-e2e-uk-requirements.md, section 7), except where marked.
  announceNamed:
    "A client asked for you: {area}, {jurisdiction}. Urgency: {urgency}. Please accept or pass by {closes}. If you do neither, the request closes and the client may ask someone else.",
  announceNamedParagraph:
    "It's yours to accept until {closes}. If you pass or don't reply, the request closes. Once you accept, you'll see the names so you can check for a conflict, and you have 24 hours to approve.",
  reminder: {
    subject: "Your hold on a client request ends in 2 hours",
    text: "Your 24-hour hold on a client request ends at {ends}. Check for conflicts and approve it before then, or the request closes.",
    paragraph: "Check for conflicts and approve the request before then, or it closes and you won't see it again.",
  },
  holdLapsed: {
    title: "A client request closed",
    message: "The 24 hours ran out before you approved the request, so it has closed. You can no longer see the names.",
  },
  // PLACEHOLDER: not in any draft. Wren to write.
  requestClosedForLawyer: {
    title: "A client request closed",
    message: "The request closed before it was approved, so you can no longer see it.",
  },
  clientExpired: {
    heading: "Your lawyer request has closed",
    reason: "The solicitor you chose didn't take on your request within 24 hours, so it has closed. They no longer have access to it.",
  },
  // PLACEHOLDER: no draft exists for an old request that went to several lawyers. Wren to write; Pixel's stand-in only.
  clientExpiredBroadcast: {
    heading: "Your lawyer request has closed",
    reason: "No lawyer took on your request in time, so it has closed.",
  },
  approved: {
    heading: "{lawyer} approved your case",
    message: "{lawyer} has approved your case and can now see what you shared. You can message them from your case. Agree their fees with them directly; ilovelawyer takes no part in it.",
  },

  // Wren's consent text, section 7. DRAFT, NOT APPROVED. Needs a UK solicitor's review.
  directConsent: {
    version: "2026-11-29-direct-approve-draft-1",
    text: [
      "We'll share a short summary of your case with the solicitor you chose, and only them. It leaves out names and documents.",
      "If they accept to look at it, they'll see your name and the names of the people and organisations in your case. This is only so they can check for a conflict of interest. They have 24 hours to reply.",
      "If they find no conflict and approve your case, they can read your full case, its documents and your chat with the AI. If they don't approve or don't reply, they lose sight of the names, your request closes and it isn't passed to anyone else. You can ask another solicitor.",
      "ilovelawyer doesn't set, collect or take any part of the solicitor's fee. If you hire them, you agree their fees and pay them directly. Either of you can end this at any time. After you hire them, they may keep a copy of your case, as solicitors are required to keep their files.",
    ].join("\n\n"),
  },
};

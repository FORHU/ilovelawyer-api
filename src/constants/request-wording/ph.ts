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
};

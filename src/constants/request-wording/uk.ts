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
};

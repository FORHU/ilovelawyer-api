import type { TenantCode } from "../types/tenant-code";
import logger from "../utils/logger";
import { sendEmail } from "../utils/mailer";

/** Where the lawyer site's contact form goes. CONTACT_INBOX overrides it (a test inbox in dev). */
export const DEFAULT_CONTACT_INBOX = "ilovelawyer@forhu.ai";
const contactInbox = () => process.env.CONTACT_INBOX?.trim() || DEFAULT_CONTACT_INBOX;

export interface ContactMessage {
  name: string;
  email: string;
  firm?: string;
  subject: string;
  message: string;
  /** The honeypot: only a bot fills it in. */
  website?: string;
}

/** One line, as a mail header must be: no line breaks, no runs of spaces. */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * Sends a message from the lawyer site's contact page to the ilovelawyer inbox, as plain text (the
 * visitor's words are never put into HTML). Replying answers the visitor, not the platform's
 * address. A message with the honeypot filled in is dropped without a word, so a bot learns nothing.
 * True when it was sent.
 */
export async function sendContactMessage(input: ContactMessage, site: TenantCode | null, transport: typeof sendEmail = sendEmail): Promise<boolean> {
  if (input.website?.trim()) {
    logger.info("Contact form: dropped a message with the honeypot filled in", { site });
    return false;
  }
  const name = oneLine(input.name);
  const firm = input.firm ? oneLine(input.firm) : "";
  const text = [
    "A message from the contact page on the lawyer site.",
    "",
    `Name: ${name}`,
    `Email: ${input.email}`,
    `Firm: ${firm || "Not given"}`,
    `Site: ${site ?? "Not known"}`,
    "",
    `Subject: ${oneLine(input.subject)}`,
    "",
    input.message,
  ].join("\n");
  await transport({
    to: contactInbox(),
    replyTo: input.email,
    subject: `Contact form: ${oneLine(input.subject)} (${name}${site ? `, ${site}` : ""})`.slice(0, 250),
    text,
    timeoutMs: 10_000,
  });
  logger.info("Contact form: message sent", { site });
  return true;
}

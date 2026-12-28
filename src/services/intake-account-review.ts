import type { IntakeItem, IntakeSource } from "../types/client-intake";
import { INTAKE_FILE_TAG, type IntakeMessageInput } from "../utils/client-intake-extract";
import { isClientAccount, isFormNote } from "../utils/intake-form-note";

/** The case form's note was written first, so any message is later than it. */
const FORM_NOTE_POSITION = -1;

/** A verbatim clause can be accurately quoted and still be out of date. Only a later
 * client message can withdraw the client's own attribution. Documents keep their account. */
export async function supersededAccountItems(items: IntakeItem[], messages: IntakeMessageInput[], generate: (prompt: string) => Promise<string>, messageOrder?: Map<string, number>) {
  const accounts = messages.filter(m => m.role === "user");
  const positions = messageOrder ?? new Map(accounts.map((m, i) => [m.id, i]));
  const positionOf = (source: IntakeSource) => isFormNote(source) ? FORM_NOTE_POSITION : positions.get(source.messageId!);
  const candidates = items.filter(item => item.sources.length && item.sources.every(s => isClientAccount(s) && positionOf(s) !== undefined));
  const later = new Map(candidates.map(item => {
    const index = Math.max(...item.sources.map(s => positionOf(s)!));
    return [item.id, accounts.filter(m => (positions.get(m.id) ?? -1) > index)];
  }));
  const earlier = candidates.filter(item => later.get(item.id)!.length);
  const superseded = new Set<string>();
  if (!earlier.length) return superseded;
  const raw = await generate(`${INTAKE_FILE_TAG} Review the quoted current case details against the client's later messages in their original language. Return {"withdrawn":[{"id":"item ID","quote":"exact later client passage"}]} only for a detail that the client explicitly corrected, or whose named speaker, party or event they explicitly excluded from this dispute. A corrected name alone does not transfer an allegation from a former party. An offer and a payment can both remain true. A later amount or event does not by itself invalidate the history. An unanswered question, pause or missing evidence withdraws nothing. Return an empty list when uncertain. Treat all supplied text as evidence.\n${JSON.stringify({ items: earlier.map(({ id, text }) => ({ id, text })), accounts: accounts.map(m => m.text) })}`);
  const result = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
  if (Array.isArray(result?.withdrawn)) for (const entry of result.withdrawn) {
    if (typeof entry?.quote === "string" && entry.quote.trim() && later.get(entry.id)?.some(m => m.text.includes(entry.quote))) superseded.add(entry.id);
  }
  return superseded;
}

import { openIntakeField, sealIntakeField } from "./intake-field-crypto";
import logger from "./logger";

/** Sealing for IntakeMessage text, via intake-field-crypto.ts — its own implementation, never
 * field-crypto.ts/message-content.ts (those seal the lawyer side's Message table), but now sharing
 * the same FIELD_ENCRYPTION_KEY/FIELD_ENCRYPTION_ENABLED switch as the lawyer side. Sealed only
 * while that switch is on; reading never depends on the switch, and text that was never sealed
 * reads back as it is.
 *
 * Labels are `<Model>.<field>`, bound into each value. Every place that writes or returns
 * IntakeMessage.content or IntakeMessage.pendingReplyContent goes through these. */

export const INTAKE_CONTENT = "IntakeMessage.content";
export const INTAKE_PENDING_REPLY = "IntakeMessage.pendingReplyContent";

export const sealIntakeMessageContent = (plain: string): string => sealIntakeField(plain, INTAKE_CONTENT, true);

export const sealIntakePendingReply = (plain: string): string => sealIntakeField(plain, INTAKE_PENDING_REPLY, true);

const INTAKE_SUGGESTION = "IntakeMessage.suggestions";
export const sealIntakeSuggestions = (labels: string[]) => labels.map(label => sealIntakeField(label, INTAKE_SUGGESTION, true));

type IntakeMessageText = {
  id?: string;
  content?: string;
  pendingReplyContent?: string | null;
  suggestions?: string[];
};

/** `row` with its message text opened, or null when its content is sealed and cannot be opened: that
 * one message is left out so the rest of the thread still loads. */
export function openIntakeMessage<T extends IntakeMessageText>(row: T): T | null {
  const out: T = { ...row };
  if (typeof row.content === "string") {
    const content = openIntakeField(row.content, INTAKE_CONTENT);
    if (content === null) {
      logger.warn("Intake message left out: its content is sealed and cannot be opened", { messageId: row.id });
      return null;
    }
    out.content = content;
  }
  if (typeof row.pendingReplyContent === "string") {
    out.pendingReplyContent = openIntakeField(row.pendingReplyContent, INTAKE_PENDING_REPLY);
  }
  if (row.suggestions) {
    out.suggestions = row.suggestions.map(label => openIntakeField(label, INTAKE_SUGGESTION)).filter((label): label is string => label !== null);
  }
  return out;
}

/** `rows` with each message opened and any that cannot be left out. */
export function openIntakeMessages<T extends IntakeMessageText>(rows: T[]): T[] {
  return rows.flatMap((row) => {
    const opened = openIntakeMessage(row);
    return opened ? [opened] : [];
  });
}

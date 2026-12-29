/**
 * What a client's Interview message is about, as the client app's scope chip picks it: the whole
 * case (the default, and what a message with no scope means), one of the case's documents, or a
 * general question that isn't about the case's facts. It only changes what the AI reads and is
 * told for that one turn; what the turn files into the case is decided as for any other message.
 */
export const MESSAGE_SCOPE_KINDS = ["case", "document", "general"] as const;

export type MessageScope = { kind: "case" } | { kind: "general" } | { kind: "document"; documentId: string };

/** A whole-case scope is the same as none, so it is never carried further than the route. */
export function narrowingScope(scope: MessageScope | undefined): Exclude<MessageScope, { kind: "case" }> | undefined {
  return scope && scope.kind !== "case" ? scope : undefined;
}

/**
 * The documents the AI may read for a scoped turn, and the line telling it what the client asked
 * about. Files sent with the message are always kept: the client chose them. A document scope whose
 * document has left the case since the message was sent falls back to the whole case.
 */
export function scopedDocuments<D extends { id: string; name: string }>(
  scope: MessageScope | undefined,
  documents: D[],
  attached: string[],
): { documents: D[]; askedAbout?: string } {
  if (!scope || scope.kind === "case") return { documents };
  const sent = (d: D) => attached.includes(d.id);
  if (scope.kind === "general") {
    return {
      documents: documents.filter(sent),
      askedAbout:
        "The client is asking a general question, not about the facts of their case. Answer it in general terms " +
        "and don't draw on their case documents.",
    };
  }
  const chosen = documents.find((d) => d.id === scope.documentId);
  if (!chosen) return { documents };
  return {
    documents: documents.filter((d) => d === chosen || sent(d)),
    askedAbout:
      `The client is asking about one document in their case, ${JSON.stringify(chosen.name)}. Answer from that ` +
      "document, and say so if it doesn't hold the answer.",
  };
}

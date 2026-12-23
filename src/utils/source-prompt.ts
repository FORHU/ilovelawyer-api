import ChatRepo from "../repositories/chat.repository";

/** The user turn behind something a chat reply produced (a decision, an edit applied from chat). */
export interface SourcePrompt {
  messageId: string;
  consultationId: string;
  content: string;
  createdAt: Date;
}

/**
 * The prompt behind each assistant reply in `replyIds`: the reply's parentMessageId, two batched
 * lookups rather than one per reply. A reply that was deleted, or whose prompt was, is absent.
 *
 * With `caseId`, only prompts asked in a consultation on that case are returned: a lawyer's own
 * case-less chat can still act on a case, and its words must not show to the rest of the case.
 */
export async function sourcePromptsFor(replyIds: string[], caseId?: string): Promise<Map<string, SourcePrompt>> {
  const ids = [...new Set(replyIds)];
  if (!ids.length) return new Map();
  const [replies, onCase] = await Promise.all([
    ChatRepo.findManyByIds(ids),
    caseId ? ChatRepo.listConsultationIdsByCase(caseId).then((rows) => new Set(rows.map((r) => r.id))) : null,
  ]);
  const prompts = await ChatRepo.findManyByIds([...new Set(replies.map((m) => m.parentMessageId).filter((id): id is string => !!id))]);
  const promptById = new Map(prompts.map((m) => [m.id, m]));
  const result = new Map<string, SourcePrompt>();
  for (const reply of replies) {
    const prompt = reply.parentMessageId ? promptById.get(reply.parentMessageId) : undefined;
    if (!prompt || (onCase && !onCase.has(prompt.consultationId))) continue;
    result.set(reply.id, { messageId: prompt.id, consultationId: prompt.consultationId, content: prompt.content, createdAt: prompt.createdAt });
  }
  return result;
}

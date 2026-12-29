import prisma from "../lib/prisma";
import { assertClientAiOpen } from "../constants/client-sites.constants";
import IntakeChatRepo from "../repositories/intake-chat.repository";
import { callChatWonderRest, getChatWonderSessionId } from "../utils/chatWonder";
import { languageOf } from "../utils/client-questions-plan";
import { extractLocalEvidenceText } from "../utils/document-text-extraction";
import {
  QUESTION_CONTENT_MAX_CHARS,
  QUESTION_STORY_MAX_CHARS,
  buildQuestionPrompt,
  readQuestionReply,
  type EvidenceQuestion,
} from "../utils/evidence-question-plan";
import { openIntakeField, sealIntakeField } from "../utils/intake-field-crypto";
import { maskResidentNumbers } from "../utils/kr-resident-number";
import logger from "../utils/logger";
import { getObjectBuffer, getObjectSize } from "../utils/s3";
import type { ClientWorkspace } from "./client-case.service";
import ConsentSvc from "./consent.service";

/** Bound into the sealed value. The waiting upload's copy uses it too, so adding the file to the
 * case moves the ciphertext as it is (DocumentSvc.create). */
export const EVIDENCE_QUESTION = "Document.evidenceQuestion";

/** The most of a file that is read for its question, as for its dates. */
const READ_MAX_BYTES = 12 * 1024 * 1024;

export const sealEvidenceQuestion = (question: EvidenceQuestion): string =>
  sealIntakeField(JSON.stringify(question), EVIDENCE_QUESTION, true) as string;

/** A stored question, opened: null when there's none, or it can't be opened or read. */
export function openEvidenceQuestion(stored: string | null | undefined): EvidenceQuestion | null {
  const plain = stored ? openIntakeField(stored, EVIDENCE_QUESTION) : null;
  if (!plain) return null;
  try {
    const q = JSON.parse(plain) as Partial<EvidenceQuestion>;
    if (typeof q.text !== "string" || !Array.isArray(q.answers) || !q.answers.every((a) => typeof a === "string")) return null;
    return {
      text: q.text,
      answers: q.answers,
      answer: typeof q.answer === "string" ? q.answer : null,
      description: typeof q.description === "string" ? q.description : null,
    };
  } catch {
    return null;
  }
}

/** The question and the client's tap answer, for the lawyer and the AI case reading: only once the
 * client has answered, since an unanswered question is the AI's, not something the client said. */
export function answeredQuestion(stored: string | null | undefined): { question: string; answer: string } | null {
  const q = openEvidenceQuestion(stored);
  return q?.answer ? { question: q.text, answer: q.answer } : null;
}

/** What kind of file the prompt is told it is, from its type and name. */
export function fileKind(contentType: string, filename: string): string {
  const type = contentType.toLowerCase();
  if (type.startsWith("image/")) return "a photo or screenshot";
  if (type.startsWith("video/")) return "a video";
  if (type.startsWith("audio/")) return "a recording";
  if (type === "message/rfc822" || /\.eml$/i.test(filename)) return "an email";
  return "a document";
}

/**
 * Asks the AI for one question about a file the client has just uploaded to add to the case, with
 * two or three answers to tap and a line on what it appears to be, and keeps it on the waiting
 * upload for the evidence card. Run once per upload, in the background, as the date suggestion is
 * (evidence-date.service.ts): what can be read from the file is read here, from the waiting copy,
 * because the case's document reading only starts once it is added. Only with the client's AI
 * consent, on a site whose client AI is open. Optional: it never throws, and a file with no usable
 * question simply has none.
 */
export async function suggestEvidenceQuestion(
  workspace: ClientWorkspace,
  userId: string,
  caseId: string,
  grant: { key: string; filename: string; contentType: string },
): Promise<void> {
  try {
    assertClientAiOpen(workspace.tenantCode);
    if (!(await ConsentSvc.mayRunAi(userId))) return;
    const where = { key: grant.key, caseId, userId, cancelledAt: null, uploadedAt: { not: null }, expiresAt: { gt: new Date() } };
    const claimed = await prisma.documentUploadGrant.updateMany({
      where: { ...where, questionStartedAt: null },
      data: { questionStartedAt: new Date() },
    });
    if (!claimed.count) return;
    const bytes = await getObjectSize(grant.key);
    const content = bytes && bytes <= READ_MAX_BYTES
      ? await extractLocalEvidenceText(await getObjectBuffer(grant.key), grant.contentType, grant.filename).catch(() => "")
      : "";
    const story = (await IntakeChatRepo.listByCase(caseId)).find((m) => m.role === "user")?.content ?? "";
    const language = languageOf(story, workspace.tenantCode);
    const prompt = buildQuestionPrompt({
      name: grant.filename,
      kind: fileKind(grant.contentType, grant.filename),
      content: maskResidentNumbers(content, workspace.tenantCode).slice(0, QUESTION_CONTENT_MAX_CHARS),
      story: story.slice(0, QUESTION_STORY_MAX_CHARS),
      language,
    });
    // A JSON-writing task, routed as the document note's is; the language is named in the prompt.
    const answer = await callChatWonderRest(prompt, await getChatWonderSessionId(), undefined, workspace.tenantCode, {
      audience: "clients",
      usage: { feature: "clientEvidenceQuestion", userId, caseId },
    });
    const question = readQuestionReply(String(answer.response ?? answer.intermediate_response ?? ""), language);
    if (!question) {
      logger.info("Client evidence: no usable question for a waiting file", { caseId });
      return;
    }
    if (!(await ConsentSvc.mayRunAi(userId))) return;
    await prisma.documentUploadGrant.updateMany({ where: { ...where, pendingQuestion: null }, data: { pendingQuestion: sealEvidenceQuestion(question) } });
  } catch (err) {
    // Never the error's message: a provider's can repeat what the file says.
    logger.warn("Client evidence: asking about a waiting file failed", { caseId, error: err instanceof Error ? err.name : typeof err });
  }
}

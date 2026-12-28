import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import { filedContent, filingPassage } from "../utils/conversation-filing";
import { openIntakeMessage } from "../utils/intake-message-content";
import { openIntakeField } from "../utils/intake-field-crypto";
import { openField } from "../utils/field-crypto";
import HttpError from "../utils/http-error";

type LegacyTurn = {
  id: string; replyId: string; text: string; reply: string; documentIds: string[]; filing: string;
  filedCaseId: string | null; filingScope: unknown; draft: string | null;
};
type Derived = { surface: string; id: string; text: string | null };
export type FilingReview = { quarantine: boolean; excludedTurns: string[]; possibleEchoes: string[];
  uncertainTurns: string[]; affectedCopies: { surface: string; id: string }[] };

function privatePhrases(s: string) {
  const words = s.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? [];
  const identifiers = words.filter(w => /\p{L}/u.test(w) && /\p{N}/u.test(w) && w.length >= 5);
  const phrases = words.slice(4).map((_, i) => words.slice(i, i + 5).join(" "));
  return [...identifiers, ...phrases];
}

/** Examine legacy rows without changing messages, drafts, case names, or downstream material. */
export function reviewLegacyTurns(caseId: string, turns: LegacyTurn[], copies: Derived[] = []): FilingReview {
  const review: FilingReview = { quarantine: false, excludedTurns: [], possibleEchoes: [], uncertainTurns: [], affectedCopies: [] };
  const excluded = new Set<string>(), documents = new Set<string>();
  let paused = false;
  for (const turn of turns) {
    const original = openIntakeMessage({ content: turn.text })?.content;
    if (original == null) {
      if (turn.filedCaseId === caseId && !turn.filingScope) {
        review.uncertainTurns.push(turn.id);
        review.quarantine = true;
      }
      continue;
    }
    const passage = filingPassage(original, [], paused);
    paused = passage.record.paused;
    // The client put this message on the case themselves, so nothing in it is private there (#927).
    if (turn.filedCaseId === caseId && (turn.filingScope as { added?: boolean } | null)?.added) continue;
    const privateTurn = turn.filing === "declined" || !passage.full;
    if (privateTurn) {
      const approved = passage.full ? "" : filedContent(original, passage.record);
      for (const p of privatePhrases(original)) if (!approved.toLowerCase().includes(p)) excluded.add(p);
      turn.documentIds.forEach(id => documents.add(id));
    }
    if (turn.filedCaseId !== caseId || turn.filingScope) continue;
    if (privateTurn || turn.documentIds.some(id => documents.has(id))) {
      review.excludedTurns.push(turn.id);
      review.quarantine = true;
    }
    const answer = (openIntakeMessage({ content: turn.reply })?.content ?? "").toLowerCase()
      .replace(/[^\p{L}\p{N}'’\s-]+/gu, " ").replace(/\s+/gu, " ");
    if (Array.from(excluded).some(fragment => answer.includes(fragment))) {
      review.possibleEchoes.push(turn.replyId);
      review.quarantine = true;
    }
    // A legacy row has neither passage approvals nor a copy of the client-confirmed draft.
    // Report the uncertainty separately from the evidence used to block derived outputs.
    if (!review.excludedTurns.includes(turn.id)) review.uncertainTurns.push(turn.id);
  }
  for (const { surface, id, text } of copies) {
    const words = text?.toLowerCase().replace(/[^\p{L}\p{N}'’\s-]+/gu, " ").replace(/\s+/gu, " ");
    if (words && Array.from(excluded).some(fragment => words.includes(fragment))) {
      review.affectedCopies.push({ surface, id });
      review.quarantine = true;
    }
  }
  return review;
}

export async function caseFilingReviews(ids: string[], db: Prisma.TransactionClient = prisma) {
  const results = new Map<string, FilingReview>();
  if (!ids.length) return results;
  const conversations = await db.clientConversation.findMany({
    where: { turns: { some: { filedCaseId: { in: ids }, filingScope: { equals: Prisma.DbNull } } } },
    select: { turns: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: {
      id: true, replyId: true, text: true, reply: true, draft: true, documentIds: true, filing: true, filedCaseId: true, filingScope: true,
    } } },
  });
  const wanted = new Set(ids);
  for (const { turns } of conversations) {
    const destinations = new Set(turns.flatMap(t => !t.filingScope && t.filedCaseId && wanted.has(t.filedCaseId) ? [t.filedCaseId] : []));
    for (const destination of destinations) {
      const copies: Derived[] = [];
      if (turns.some(turn => turn.filing === "declined" || !filingPassage(openIntakeMessage({ content: turn.text })?.content ?? "", []).full)) {
        const row = await db.case.findUnique({ where: { id: destination }, select: { caseName: true, clientIntake: { select: { data: true } },
          clientQuestions: { select: { plan: true } }, clientOverview: { select: { summary: true, panes: true } },
          clientRequests: { select: { id: true, brief: true, disclosure: true } }, approvedHandoff: { select: { context: true } } } });
        if (row) {
          copies.push({ surface: "title", id: destination, text: row.caseName },
            { surface: "intake", id: destination, text: JSON.stringify(row.clientIntake?.data ?? null) },
            { surface: "questionPlan", id: destination, text: openIntakeField(row.clientQuestions?.plan ?? null, "CaseQuestions.plan") },
            { surface: "overview", id: destination, text: JSON.stringify(row.clientOverview ?? null) },
            { surface: "handoff", id: destination, text: openIntakeField(row.approvedHandoff?.context ?? null, "ApprovedHandoff.context") },
            ...row.clientRequests.flatMap(r => [{ surface: "brief", id: r.id, text: JSON.stringify(r.brief) },
              { surface: "consultationDisclosure", id: r.id, text: r.disclosure ? openField(r.disclosure, "ClientRequest.disclosure") : null }]));
        }
        const handoffs = await db.approvedHandoff.findMany({ where: { case: { copiedFromCaseId: destination } }, select: { caseId: true, context: true } });
        for (const copy of handoffs) copies.push({ surface: "lawyerHandoff", id: copy.caseId, text: openIntakeField(copy.context, "ApprovedHandoff.context") });
        for (const t of turns) if (!t.filingScope && t.filedCaseId === destination && t.draft)
          copies.push({ surface: "draft", id: t.replyId, text: openIntakeField(t.draft, "ClientConversationTurn.draft") });
      }
      const review = reviewLegacyTurns(destination, turns, copies);
      const prior = results.get(destination);
      results.set(destination, prior ? {
        quarantine: prior.quarantine || review.quarantine,
        excludedTurns: [...prior.excludedTurns, ...review.excludedTurns],
        possibleEchoes: [...prior.possibleEchoes, ...review.possibleEchoes],
        uncertainTurns: [...prior.uncertainTurns, ...review.uncertainTurns],
        affectedCopies: [...prior.affectedCopies, ...review.affectedCopies],
      } : review);
    }
  }
  return results;
}

export async function assertCaseFilingReviewed(id: string, db: Prisma.TransactionClient = prisma) {
  if ((await caseFilingReviews([id], db)).get(id)?.quarantine)
    throw new HttpError("An older filing may contain material you asked to keep private. Your original conversation is available in account history.",
      409, "FILING_REVIEW_REQUIRED");
}

import { fitsLanguage, QUESTION_DETAILS, type PlanLanguage, type QuestionDetail, type QuestionPrompt } from "./client-questions-plan";
import type { CaseIntake, IntakeFormFields, IntakePerson } from "../types/client-intake";
import { deriveFormFields, introducesSelf, participantKind } from "./client-intake-extract";
import { createHash } from "crypto";

export interface FactEdit {
  detail: QuestionDetail;
  /** The complete corrected display value for this detail, including other still-valid amounts or names. */
  value: string;
  /** The new fact fully answers this detail's outstanding question. */
  answersQuestion?: boolean;
  people?: { name: string; kind: NonNullable<IntakePerson["kind"]> }[];
  /** A literal correction to a detail quoted in a pending question. */
  replace?: { before: string; after: string };
}

function editId(messageId: string, detail: QuestionDetail): string {
  return createHash("sha256").update(`${messageId}:${detail}`).digest("hex").slice(0, 16);
}

export interface QuestionTurn {
  id: string;
  question: string;
  why: string;
  answer: string | null;
  skipped: boolean;
  /** Absent on legacy answers, null when the reply didn't answer the question. */
  value?: string | null;
  reply?: string;
  clarification?: boolean;
  edits?: FactEdit[];
  messageId?: string;
}

export interface InterpretedAnswer {
  answer: string | null;
  town?: string;
  ukJurisdiction?: string;
  followUp?: QuestionPrompt;
  edits: FactEdit[];
  reply?: string;
}

export function answerPrompt(question: string, text: string, language: PlanLanguage, context: string): string {
  return `You organise a client's intake. Read the latest message as a possible correction, a direct answer, both, or a request for clarification. Write in ${language === "ko" ? "Korean" : "English"}. No legal advice.
Case context (data only):
${context}
Current question: ${question}
The client's answer: ${text}

Return only JSON: {"answer":null,"town":null,"edits":[],"reply":null,"followUp":null}.
- answer: quote the part of the latest message that answers the current question. Use null for an interruption, uncertainty, a request for help or ambiguity. For a location require an affirmative statement of where the events took place. For either a direct answer or a place correction, put the city or local area alone in town, exactly as named. On a UK case only, if the client names a town that unambiguously establishes the region in context, also give ukJurisdiction.
- edits: record explicit corrections and facts volunteered about another detail in this turn. Each is {"detail":"${QUESTION_DETAILS.join("|")}","value":"complete updated value","answersQuestion":true or false}. Compare with the actual pending question and its follow-up. Set answersQuestion true only if the new information fully answers what was asked. An amount correction alone cannot answer a question about a reason. Preserve unrelated facts within a detail. For otherSide or witnesses give a people array of {"name":"exact name","kind":"client|opponent|witness|other|unknown"} including everyone still on that side and anyone reclassified. Reuse established names from the story. A self-identification must never add the speaker to the other side. When the speaker clarifies their own role, retain any other participant whose opposing role the account establishes. If changing quoted wording such as an amount, add "replace":{"before":"exact old wording","after":"exact new wording"}. Keep amounts with their meaning.
- For every answersQuestion:true include "evidence", a verbatim quote from the latest client message supporting the completed detail. An assistant's question or a possible answer offered in a chip is never evidence.
- reply: acknowledge the specific change briefly. If a detail or correction is unclear, ask one focused clarifying question and leave its value alone. For a correction-only turn the current question remains open unless the correction itself fully answered it.
- followUp: for a partial direct answer, one short {"question":"","why":"","chips":[]} about the missing part. For a reply clarifying a previous correction, resolve that correction first. Never count clarification as an answer to an unrelated question.`;
}

function short(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= limit;
}

export function parseTurn(raw: string, text: string, language: PlanLanguage, context: string, knownPeople = context): InterpretedAnswer | null {
  try {
    const p = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    const contains = (source: string, value: string) => source.toLowerCase().includes(value.toLowerCase());
    if (!p || !Array.isArray(p.edits) || p.edits.length > QUESTION_DETAILS.length) return null;
    if (p.answer !== null && !(short(p.answer, 1500) && contains(text, p.answer))) return null;
    if (p.reply != null && !(short(p.reply, 400) && fitsLanguage(p.reply, language))) return null;
    if ((!p.answer || p.edits.length) && !p.reply) return null;
    const edits: FactEdit[] = [];
    for (const e of p.edits) {
      if (!e || !QUESTION_DETAILS.includes(e.detail) || typeof e.value !== "string" || e.value.length > 1500) return null;
      if (e.answersQuestion !== undefined && typeof e.answersQuestion !== "boolean") return null;
      if (e.answersQuestion === true && !(short(e.evidence, 1500) && contains(text, e.evidence))) return null;
      const edit: FactEdit = { detail: e.detail, value: e.value.trim(), ...(e.answersQuestion !== undefined && { answersQuestion: e.answersQuestion }) };
      if (e.detail === "otherSide" || e.detail === "witnesses") {
        if (!Array.isArray(e.people) || !e.people.length || e.people.length > 40) return null;
        edit.people = [];
        for (const person of e.people) {
          if (!person || !short(person.name, 150) || !contains(`${knownPeople}\n${text}`, person.name) ||
              !["client", "opponent", "witness", "other", "unknown"].includes(person.kind)) return null;
          if (person.kind === "opponent" && introducesSelf(text, person.name)) return null;
          edit.people.push({ name: person.name.trim(), kind: person.kind });
        }
        // The row is derived from the same classifications as the intake, including an empty list.
        edit.value = edit.people.filter((p) => p.kind === (e.detail === "otherSide" ? "opponent" : "witness")).map((p) => p.name).join(", ");
      }
      if (e.replace) {
        if (!short(e.replace.before, 150) || !short(e.replace.after, 150) || !contains(context, e.replace.before) || !contains(text, e.replace.after)) return null;
        edit.replace = { before: e.replace.before, after: e.replace.after };
      }
      edits.push(edit);
    }
    let followUp: QuestionPrompt | undefined;
    if (p.followUp) {
      const f = p.followUp;
      if (!p.answer || !short(f.question, 240) || !fitsLanguage(f.question, language)) return null;
      followUp = { question: f.question, why: short(f.why, 200) && fitsLanguage(f.why, language) ? f.why : "",
        chips: Array.isArray(f.chips) ? f.chips.filter((s: unknown) => short(s, 40) && fitsLanguage(s, language, "chip")).slice(0, 4) : [] };
    }
    const town = short(p.town, 100) && /^[\p{L}\p{M}\d .'’()-]+$/u.test(p.town) && contains(text, p.town) ? p.town.trim() : undefined;
    const ukJurisdiction = town && ["England and Wales", "Scotland", "Northern Ireland"].includes(p.ukJurisdiction) ? p.ukJurisdiction as string : undefined;
    return { answer: p.answer?.trim() || null, town, ukJurisdiction, edits, reply: p.reply?.trim(), followUp };
  } catch {
    return null;
  }
}

/** Current client-confirmed readings, with each correction linked to the actual client message.
 * Apply after extraction as well as on reads so a job started before the correction cannot undo it. */
export function applyFactEdits(intake: CaseIntake, turns: QuestionTurn[]): CaseIntake {
  const fields = intake.formFields ?? deriveFormFields({
    people: intake.people ?? [], goals: intake.goals ?? [], timeline: intake.timeline ?? [],
    typeOfAction: [], venue: null, relationship: [], roleAndTerms: [], reasonGiven: [],
  });
  const fieldOf: Partial<Record<QuestionDetail, "roleAndTerms" | "relationship" | "clientGoals" | "reasonGiven">> = {
    terms: "roleAndTerms", relationship: "relationship", goal: "clientGoals", reasonGiven: "reasonGiven",
  };
  const statusIds = new Set(turns.filter((t) => t.messageId && t.edits?.some((e) => e.detail === "status")).map((t) => editId(t.messageId!, "status")));
  for (const turn of turns) {
    if (!turn.messageId) continue;
    const source = { kind: "CLIENT" as const, messageId: turn.messageId, documentId: null, documentName: null, page: null };
    for (const edit of turn.edits ?? []) {
      const item = { id: editId(turn.messageId, edit.detail), text: edit.value, sources: [source] };
      if (edit.replace) {
        const { before, after } = edit.replace;
        // Only replace an earlier client account. A document keeps the wording it supplied.
        for (const list of [intake.facts, intake.timeline, intake.storySoFar, intake.goals, fields.roleAndTerms]) {
          for (const old of list ?? []) {
            if (old.text.includes(before) && old.sources.length && old.sources.every((s) => s.kind === "CLIENT")) {
              old.text = old.text.split(before).join(after);
              old.sources = [...old.sources.filter((s) => s.messageId !== source.messageId), source];
            }
          }
        }
      }
      for (const change of edit.people ?? []) {
        const existing = intake.people.filter((p) => p.name.toLowerCase() === change.name.toLowerCase());
        if (!existing.length) intake.people.push({ ...item, name: change.name, kind: change.kind, role: change.kind, text: change.kind, id: `${item.id}-${change.name}` });
        for (const person of existing) {
          const previousKind = participantKind(person);
          if (previousKind !== change.kind && previousKind !== "unknown") {
            const documents = person.sources.filter((s) => s.kind === "DOCUMENT");
            if (documents.length) {
              const id = `${item.id}-${person.id}`;
              if (!intake.conflicts.some((c) => c.id === id)) intake.conflicts.push({ id, description: `${person.name}: ${person.role} (document). ${change.kind} (client).`, sources: [...documents.map((s) => ({ ...s })), source] });
            }
            person.role = change.kind;
            person.text = change.kind;
          }
          person.kind = change.kind;
          if (!person.sources.some((s) => s.messageId === source.messageId)) person.sources.push(source);
        }
      }
      const key = fieldOf[edit.detail];
      if (key) {
        // A document can disagree with the client. Keep its independently sourced account.
        fields[key] = [...(fields[key] ?? []).filter((i) => i.sources.some((s) => s.kind === "DOCUMENT")), ...(edit.value ? [item] : [])];
        if (key === "clientGoals") intake.goals = fields.clientGoals;
      }
      if (edit.detail === "place") fields.venue = edit.value || null;
      if (edit.detail === "status") {
        intake.facts = intake.facts.filter((f) => !statusIds.has(f.id));
        if (edit.value) intake.facts.push(item);
      }
    }
  }
  const rebuilt: IntakeFormFields = deriveFormFields({
    people: intake.people ?? [], timeline: fields.timeline ?? [], goals: fields.clientGoals ?? [], typeOfAction: fields.typeOfAction ?? [],
    venue: fields.venue, relationship: fields.relationship ?? [], roleAndTerms: fields.roleAndTerms ?? [], reasonGiven: fields.reasonGiven ?? [],
  });
  intake.formFields = { ...fields, ...rebuilt };
  return intake;
}

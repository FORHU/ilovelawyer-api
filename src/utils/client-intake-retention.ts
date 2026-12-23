import type { CaseIntake, IntakeSource } from "../types/client-intake";
import { MAX_LIST, participantKind, STORY_SO_FAR_MAX, type ParsedIntake } from "./client-intake-extract";
import { currentDocumentSource, type DocumentRevision } from "./intake-document-provenance";
import { mergeSameEvents, sameIntakeSource, sameTimelineEvent } from "./intake-timeline-merge";

type Sourced = { id: string; sources: IntakeSource[] };

/** An omission is not a withdrawal. Keep earlier citations that still resolve in
 * this case, including messages outside the reader's 60-message context window. */
export function retainSourcedIntake(read: ParsedIntake, prior: CaseIntake, userIds: Set<string>, documents: (DocumentRevision & { name: string })[], messageOrder: string[]) {
  const names = new Map(documents.map(d => [d.id, d.name]));
  const order = new Map(messageOrder.map((id, index) => [id, index]));
  const latestClient = (item: Sourced) => Math.max(-1, ...item.sources.map(s => order.get(s.messageId ?? "") ?? -1));
  // `same` also matches an old item to a new one that says the same thing in other words.
  function merge<T extends Sourced>(current: T[], previous: T[] | undefined, minSources = 1, same?: (a: T, b: T) => boolean): T[] {
    const byId = new Map(current.map(item => [item.id, item]));
    for (const old of previous ?? []) {
      const sources = (old.sources ?? []).flatMap(source => {
        if (source.kind === "CLIENT" && source.messageId && userIds.has(source.messageId)) return [source];
        const name = currentDocumentSource(source, documents) && names.get(source.documentId!);
        return name ? [{ ...source, documentName: name }] : [];
      });
      if (sources.length < minSources || sources.length !== old.sources.length) continue;
      const kept = { ...old, sources };
      const next = byId.get(old.id) ?? (same && [...byId.values()].find(item => same(item, kept)));
      if (!next) byId.set(old.id, kept);
      else for (const source of sources) {
        if (!next.sources.some(s => sameIntakeSource(s, source))) next.sources.push(source);
      }
    }
    return [...byId.values()];
  }
  // A role can change even when the participant's stable name ID is unchanged.
  // The old role's evidence must not be attributed to the new one.
  const oldPeople = merge([], prior.people).filter(old => {
    const next = read.people.find(person => person.id === old.id);
    if (!next || participantKind(next) === participantKind(old)) return true;
    const oldClient = latestClient(old), newClient = latestClient(next);
    if (oldClient > newClient || participantKind(next) === "unknown") {
      read.people[read.people.indexOf(next)] = old;
    }
    if ((old.sources.some(s => s.kind === "DOCUMENT") || next.sources.some(s => s.kind === "DOCUMENT")) &&
        participantKind(old) !== "unknown" && participantKind(next) !== "unknown") {
      const id = `role-${old.id}-${participantKind(old)}-${participantKind(next)}`;
      read.conflicts.push({ id, description: `${old.name}: ${old.role} / ${next.role}`, sources: [...old.sources, ...next.sources] });
    }
    return false;
  });
  read.people = merge(read.people, oldPeople);
  for (const key of ["facts", "goals", "concerns", "questionsForLawyer"] as const) read[key] = merge(read[key], prior[key]);
  // A reworded event folds into this read's wording rather than coming back as a second row; the
  // final pass also collapses copies an earlier version stored.
  read.timeline = mergeSameEvents(merge(read.timeline, prior.timeline, 1, sameTimelineEvent))
    .sort((a, b) => (a.date ?? "~").localeCompare(b.date ?? "~"))
    .slice(0, MAX_LIST);
  read.deadlines = merge(read.deadlines, prior.deadlines);
  read.conflicts = merge(read.conflicts, prior.conflicts, 2);
  read.storySoFar = merge(read.storySoFar, prior.storySoFar).slice(0, STORY_SO_FAR_MAX);
  for (const key of ["roleAndTerms", "reasonGiven", "currentStatus", "relationship"] as const) {
    read[key] = merge(read[key], prior.formFields?.[key]);
  }
}

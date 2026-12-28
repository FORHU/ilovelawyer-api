import type { CaseIntake, IntakePerson } from "../types/client-intake";
import { participantKind } from "./client-intake-extract";
import { isRoleWord } from "./recording";
import type { PlanLanguage } from "./client-questions-plan";

/** Parts a case has one person in, unless the words say otherwise ("former landlord"). */
const ONE_PERSON = new Set(["landlord", "landlady", "employer", "boss", "ceo", "president", "chairman", "owner", "may-ari", "amo",
  "집주인", "임대인", "고용주", "사업주", "사장", "대표", "대표이사"]);
/** The same, but only of the client: there can be another tenant. */
const ONE_CLIENT = new Set(["client", "tenant", "employee", "kliyente", "nangungupahan", "empleyado", "의뢰인", "세입자", "임차인", "근로자", "직원"]);
/** "CEO of Hanbit" is the CEO. "Owner of the cafe next door" isn't the owner. */
const HEADS_ONE_COMPANY = new Set(["ceo", "president", "chairman"]);
const ANOTHER = /\b(?:former|formerly|previous|old|ex|new|other|another|opposing|second|co|dating|bagong|ibang)\b|(?:^|\s)(?:전|이전|예전|새|새로운|다른)(?=\s)/iu;

function bareRole(role: string): string {
  return role.normalize("NFKC").trim().toLowerCase().replace(/^(?:(?:the|my|a|an|his|her|their|our|ang|제|내)\s+)+/u, "").replace(/^(.{2,})님$/u, "$1");
}

/** Whether `person` is the one that `unnamed`, known only as "the landlord", stands for. */
function isSamePart(unnamed: IntakePerson, person: IntakePerson): boolean {
  const role = bareRole(unnamed.name);
  const client = participantKind(unnamed) === "client";
  const [a, b] = [participantKind(unnamed), participantKind(person)];
  if (client !== (b === "client") || (a !== b && a !== "unknown" && b !== "unknown")) return false;
  if (!ONE_PERSON.has(role) && !(client && ONE_CLIENT.has(role))) return false;
  if ([unnamed.name, unnamed.role, person.role].some(text => ANOTHER.test(text))) return false;
  const parts = person.role.split(/[;,]/u).map(bareRole);
  // "집주인" can have the role "임대인". One with more to it ("CEO of Hanbit") must be the same in full.
  const own = bareRole(unnamed.role);
  if (/\s/u.test(own)) return parts.includes(own);
  return client || [role, ...(ONE_PERSON.has(own) ? [own] : [])].some(r => parts.some(part => part === r || part.startsWith(r + " named in ") || (HEADS_ONE_COMPANY.has(r) && part.startsWith(r + " of "))));
}

/** Lists someone once when they are known both by name and by role alone, and keeps every source.
 * When it could be two people, or nobody is named, the role stays, once. */
export function withoutUnnamedTwins(people: IntakePerson[]): IntakePerson[] {
  const kept: IntakePerson[] = people.filter(p => !isRoleWord(p.name)).map(p => ({ ...p, sources: [...p.sources] }));
  const named = kept.slice(), order = new Map(people.filter(p => !isRoleWord(p.name)).map((p, i) => [p, kept[i]!]));
  for (const person of people) {
    if (order.has(person)) continue;
    const same = named.filter(p => isSamePart(person, p));
    const unnamed = kept.filter(p => !named.includes(p) && bareRole(p.name) === bareRole(person.name) && bareRole(p.role) === bareRole(person.role) && participantKind(p) === participantKind(person));
    const twin = same.length === 1 ? same[0] : unnamed[0];
    if (!twin) {
      const copy = { ...person, sources: [...person.sources] };
      kept.push(copy);
      order.set(person, copy);
      continue;
    }
    if (participantKind(twin) === "unknown") twin.kind = person.kind ?? twin.kind;
    const known = new Set(twin.sources.map(s => JSON.stringify(s)));
    twin.sources.push(...person.sources.filter(s => !known.has(JSON.stringify(s))));
  }
  return people.flatMap(p => order.get(p) ?? []);
}

export const NO_NAME: Record<PlanLanguage, string> = { en: "name not given", ko: "이름 미상", tl: "hindi nabanggit ang pangalan" };

/** Known only by their part in the case, as "landlord", the landlord. */
export const isUnnamed = (p: IntakePerson) => isRoleWord(p.name) && bareRole(p.name) === bareRole(p.role);

/** The file as the client's app shows it: a fact in its case wording, and "landlord (name not
 * given)" for someone nobody has named. Only for showing: corrections look for the client's words.
 * A file saved by an earlier version can lack a list. */
export function shownIntake(intake: CaseIntake): CaseIntake {
  const shown = <T extends IntakePerson>(people: T[]) => people?.map(p => isUnnamed(p)
    ? { ...p, role: NO_NAME[intake.storyLanguage ?? "en"] } : p);
  return {
    ...intake,
    people: shown(intake.people),
    facts: intake.facts?.map(f => ({ ...f, text: f.display ?? f.text })),
    formFields: intake.formFields && { ...intake.formFields, parties: shown(intake.formFields.parties), witnesses: shown(intake.formFields.witnesses),
      ...(intake.formFields.opponents && { opponents: shown(intake.formFields.opponents) }) },
  };
}

import crypto from "crypto";
import type { CaseIntake, IntakePerson } from "../types/client-intake";
import { introducesSelf, normaliseEntityName, participantKind, withoutNonParties, type IntakeMessageInput } from "./client-intake-extract";
import { formNoteSource, formNoteText } from "./intake-form-note";
import { isPersonName, isRoleWord } from "./recording";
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

/** Roles that a word alone ("son", "letting agent", "GP") stands for when the case names exactly one
 * person in it: one entry, under the name (#928). Not "colleague" or "manager": there are often more. */
const FOLDS = /^(?:son|daughter|child|kid|baby|wife|husband|spouse|mother|mum|mom|father|dad|grand(?:son|daughter|mother|father)|(?:letting|estate|managing|property) agent|agent|agency|property manager|doctor|gp|anak|asawa|nanay|tatay|아들|딸|남편|아내|배우자|어머니|아버지|의사|공인중개사|중개인|중개사무소)$/iu;

function mentionsRole(text: string, role: string): boolean {
  const literal = role.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return /[가-힣]/u.test(role) ? text.includes(role) : new RegExp(`(?<![\\p{L}\\p{M}])${literal}(?![\\p{L}\\p{M}])`, "iu").test(text);
}

const compatible = (a: IntakePerson, b: IntakePerson) => {
  const [ka, kb] = [participantKind(a), participantKind(b)];
  if ((ka === "client") !== (kb === "client")) return false;
  return ka === kb || ka === "unknown" || kb === "unknown" || (ka === "other" && kb !== "opponent") || (kb === "other" && ka !== "opponent");
};

/** #928: "son" beside Callum, the client's son, or "letting agent" beside the letting agency, is one
 * person. Someone known only by such a role word is folded into the one named person whose role
 * says it, keeping every source. With two such people, or none, the role stays. Runs after
 * withoutUnnamedTwins, which handles the roles a case has one of. */
export function withRoleWordsFolded(people: IntakePerson[]): IntakePerson[] {
  const unnamed = (p: IntakePerson) => isRoleWord(p.name) || bareRole(p.name) === bareRole(p.role);
  const kept = people.map(p => ({ ...p, sources: [...p.sources] }));
  const named = kept.filter(p => !unnamed(p));
  return kept.filter(person => {
    if (!unnamed(person)) return true;
    const role = bareRole(person.name);
    if (!FOLDS.test(role) || ANOTHER.test(person.name) || ANOTHER.test(person.role)) return true;
    const same = named.filter(p => compatible(person, p) && !ANOTHER.test(p.role) && mentionsRole(p.role, role));
    if (same.length !== 1) return true;
    const twin = same[0]!;
    if (participantKind(twin) === "unknown" && person.kind) twin.kind = person.kind;
    const known = new Set(twin.sources.map(s => JSON.stringify(s)));
    twin.sources.push(...person.sources.filter(s => !known.has(JSON.stringify(s))));
    return false;
  });
}

const CLIENT_ROLE: Record<PlanLanguage, string> = { en: "client", ko: "의뢰인", tl: "kliyente" };
const NAME_WORD = "\\p{Lu}(?:[\\p{L}\\p{M}'’-]+|\\.)";
/** "My name is Euan MacLeod", "I'm Euan MacLeod", "Ako si Josefina Reyes", "제 이름은 최윤아입니다". */
const INTRODUCTIONS = [
  new RegExp(`(?:[Mm]y name(?: is|['’]s)|I am called|I['’]m called|[Aa]ng pangalan ko ay|[Aa]ko po si|[Aa]ko si)\\s+(${NAME_WORD}(?:\\s+(?:(?:de|dela|del|delos|van|von|bin)\\s+)?${NAME_WORD}){0,3})`, "u"),
  new RegExp(`(?:^|[.!?\\n]\\s*)(?:I am|I['’]m)\\s+(${NAME_WORD}(?:\\s+${NAME_WORD}){1,3})(?=\\s*(?:[,.!;]|$|and\\b))`, "u"),
  /(?:제 이름은|내 이름은|저는)\s*([가-힣]{2,4})(?=(?:이)?(?:입니다|이에요|예요|라고\s*합니다|이라고\s*합니다))/u,
];

function introducedName(text: string): string | null {
  for (const pattern of INTRODUCTIONS) {
    const name = pattern.exec(text)?.[1]?.trim().replace(/[.,]$/u, "");
    if (name && (isPersonName(name) || /^[가-힣]{2,4}$/u.test(name)) && !isRoleWord(name)) return name;
  }
  return null;
}

/** #928: the client is always in People, as the client. In order: someone listed but not placed
 * who introduces themselves in the client's own words, or who has the account's name, is the client;
 * otherwise the name the client gave for themselves, or the account's name where the client's
 * messages or case form say it, is added, citing where it was said. Nobody is invented: with no
 * name anywhere, the list stays as it is. Doesn't change its input. */
export function withClient(people: IntakePerson[], context: { messages: IntakeMessageInput[]; notes?: string | null; accountName?: string | null; language?: PlanLanguage }): IntakePerson[] {
  if (people.some(p => participantKind(p) === "client")) return people;
  const own = context.messages.filter(m => m.role === "user");
  const note = formNoteText(context.notes);
  const account = context.accountName?.trim() && isPersonName(context.accountName.trim()) ? normaliseEntityName(context.accountName) : null;
  const placed = (p: IntakePerson) => participantKind(p) === "unknown" && !isRoleWord(p.name);
  const self = people.find(p => placed(p) && (own.some(m => introducesSelf(m.text, p.name)) || (!!note && introducesSelf(note, p.name))))
    ?? people.find(p => placed(p) && !!account && normaliseEntityName(p.name) === account);
  if (self) return people.map(p => p === self ? { ...p, kind: "client" as const } : p);
  const role = CLIENT_ROLE[context.language ?? "en"];
  const add = (name: string, source: IntakePerson["sources"][number]): IntakePerson[] => {
    // Someone already listed in another part (a helper, a witness) isn't made the client here.
    if (people.some(p => normaliseEntityName(p.name) === normaliseEntityName(name))) return people;
    return [{ id: crypto.createHash("sha1").update(`clientPerson:${name.toLowerCase()}`).digest("hex").slice(0, 16), name, role, text: role, kind: "client", sources: [source] }, ...people];
  };
  const message = (id: string) => ({ kind: "CLIENT" as const, messageId: id, documentId: null, documentName: null, page: null });
  for (const m of [...own].reverse()) {
    const name = introducedName(m.text);
    if (name) return add(name, message(m.id));
  }
  const noted = note ? introducedName(note) : null;
  const noteSource = formNoteSource(context.notes);
  if (noted && noteSource) return add(noted, noteSource);
  if (!account || !context.accountName) return people;
  const name = context.accountName.trim();
  const says = (text: string) => new RegExp(`(?<![\\p{L}\\p{M}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{M}])`, "iu").test(text);
  const said = own.find(m => says(m.text));
  if (said) return add(name, message(said.id));
  if (note && noteSource && says(note)) return add(name, noteSource);
  return people;
}

/** The people list's own checks after reading (#928): relatives, doctors and clinics off the other
 * side, role words folded into the person they name, and the client present. */
export function checkedPeople(people: IntakePerson[], context: Parameters<typeof withClient>[1]): IntakePerson[] {
  return withClient(withRoleWordsFolded(withoutNonParties(people)), context);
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

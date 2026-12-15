import type { CaseIntake, IntakeCompleteness } from "../types/client-intake";
import { participantKind } from "./client-intake-extract";

type CaseDetails = {
  caseAreas: string[];
  clientCaseAreas?: string[] | null;
  ukJurisdiction: string | null;
  outsideUk: boolean;
  jurisdiction: string | null;
  notes: string | null;
  parties: { name: string; designation: string }[];
};

type Criterion = IntakeCompleteness["criteria"][number];

const assessmentKey: Record<string, string> = {
  problem: "problem", where: "place", "other-side": "otherSide", "what-happened": "events", "what-you-want": "goal",
};

/** Keep the same five client-facing basics when a readiness assessment supplies more evidence.
 * Current status is an additional lawyer-readiness criterion, outside this progress counter. */
export function assessedBasics(basics: Criterion[], assessment?: Criterion[]): Criterion[] {
  const confirmed = new Set(assessment?.filter(c => c.met).map(c => c.key));
  return basics.map(b => ({ ...b, met: b.met || confirmed.has(assessmentKey[b.key]!) }));
}

/** The client Overview and both conversations use the same five basics from the current case. Notes from the manual form contain two labelled paragraphs. */
export function caseBasics(c: CaseDetails, intake: CaseIntake, site: string): IntakeCompleteness["criteria"] {
  const notes = c.notes ?? "";
  const goalAt = notes.indexOf("What I want:");
  const happened = (goalAt < 0 ? notes : notes.slice(0, goalAt)).replace("What happened:", "").trim();
  const goal = goalAt < 0 ? "" : notes.slice(goalAt + "What I want:".length).trim();
  const opponents = intake.formFields.opponents;
  const hasOpponent = opponents ? opponents.length > 0 : intake.people.some(p => participantKind(p) === "opponent")
    || (c.parties ?? []).some(p => participantKind(intake.people.find(known => known.name === p.name && known.kind) ?? { role: p.designation }) === "opponent");
  return [
    { key: "problem", label: "The problem", met: !!(c.clientCaseAreas?.length || c.caseAreas?.length || intake.summary) },
    { key: "where", label: site === "UK" ? "Where in the UK" : "Where", met: site === "UK" ? !!(c.ukJurisdiction || c.outsideUk) : !!c.jurisdiction?.trim() },
    { key: "other-side", label: "The other side", met: hasOpponent },
    { key: "what-happened", label: "What happened and when", met: !!(intake.timeline?.length || happened) },
    { key: "what-you-want", label: "What you want", met: !!(intake.goals?.length || goal) },
  ];
}

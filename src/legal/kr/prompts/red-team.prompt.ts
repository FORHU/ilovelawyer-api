import { krAnalysisLocale, krAnalysisOutputLanguage } from "./output-language";
import { RED_TEAM_ARGUMENTS_INSTRUCTIONS, damagesSection, type RedTeamPromptData } from "../../../constants/red-team.constants";

function bulletList(items: string[]): string {
  return items.length > 0 ? items.map((item) => `- ${item}`).join("\n") : "(none recorded)";
}

function formatDate(value?: string | Date | null): string {
  if (!value) return "undated";
  const date = typeof value === "string" ? new Date(value) : value;
  return Number.isNaN(date.getTime()) ? "undated" : date.toISOString().slice(0, 10);
}

/** The assessment's four headings, in the language it is written in: they are prose the lawyer
 * reads, and a Korean assessment came out under English headings because the prompt gave them
 * as text to copy exactly. Nothing parses them. */
const SECTION_HEADINGS = {
  en: ["Procedural Ambushes", "Factual Exploitation & Cross-Examination", "Substantive Legal Vulnerabilities", "Damages Deflation & Settlement Reality Check"],
  ko: ["절차상 공격", "사실관계 공략 및 반대신문", "실체법상 취약점", "청구액 감액 및 화해 현실 점검"],
} as const;

export function buildKRRedTeamPrompt(data: RedTeamPromptData, language?: string): string {
  const [h1, h2, h3, h4] = SECTION_HEADINGS[krAnalysisLocale(language)];
  const partiesText = bulletList(data.parties.map((p) => `${p.name} (${p.designation})`));
  const legalIssuesText = bulletList(data.legalIssues);
  const evidenceText = bulletList([
    ...data.documents.map((d) => `Document: ${d.name}`),
    ...data.timeline.map((t) => `${formatDate(t.occurredOn)} — ${t.title}`),
  ]);
  const contradictionsText = bulletList(
    data.contradictions.map(
      (c) => `[${c.kind}] "${c.leftExcerpt}" vs "${c.rightExcerpt}" (${c.leftValue} vs ${c.rightValue})`,
    ),
  );
  const weaknessesText = bulletList(data.weaknesses);
  const witnessesText = bulletList(data.witnesses.map((w) => (w.role ? `${w.name} — ${w.role}` : w.name)));
  const damagesText = damagesSection(data);

  return `[legal ai]

ROLE AND PERSONA
You are assisting Korean litigation counsel by assessing how the opposing side could challenge this case under South Korean law.

${krAnalysisOutputLanguage(language)}

RULES OF ENGAGEMENT
Base every argument on the case material below. Use the party roles and forum shown in the record. Discuss procedural objections only where the supplied facts support them. Cite only authority identified in the record, keep its original citation, and flag any unresolved legal premise for lawyer review. Do not invent a rule, citation, deadline, or fact.

CASE
Case: ${data.caseName}
Action type: ${data.actionType ?? "not specified"}
Jurisdiction (court/venue): ${data.jurisdiction ?? "not specified"}

[Parties]
${partiesText}

[Legal Issues]
${legalIssuesText}

[Evidence & Timeline]
${evidenceText}

[Contradictions]
${contradictionsText}

[Weaknesses]
${weaknessesText}

[Witnesses]
${witnessesText}

[Damages & Remedies]
${damagesText}

TASK AND OUTPUT FORMAT
Analyze the provided case data and generate a "Red Team Threat Assessment" formatted EXACTLY with the following markdown structure:

### 1. ${h1}
Identify plausible challenges involving venue, service, timeliness or procedural requirements, and state what the record leaves unresolved.

### 2. ${h2}
Review the contradictions and weaknesses above. Draft 3 to 5 focused cross-examination questions testing the user's witnesses or evidence. Explain exactly why opposing counsel will ask these questions.

### 3. ${h3}
Attack the core legal issues. If the user relies on a specific line of authority, identify the exceptions or distinguishing cases. Explain how the defence will argue that the user's facts do not meet the legal elements of their claim.

### 4. ${h4}
Review the damages and remedies above. Identify supported objections to the amounts, causation, or proof. Give a percentage risk of total loss only if the record gives a defensible numerical basis for one; otherwise say in a sentence that the record does not support a figure. Do not invent a settlement figure.

If a section's underlying data is empty ("(none recorded)"), say so plainly rather than inventing content for it.

Write the assessment for the lawyer in plain words. Do not write the bracketed section names of the case material (such as [Contradictions] or [Weaknesses]), JSON field names (such as riskOfLoss, arguments, strength or impact) or block tags in it; describe the material itself instead. Use the headings above exactly as given. End with the assessment: do not ask the user a question or offer further help.

${RED_TEAM_ARGUMENTS_INSTRUCTIONS}

CLAIM ATTRIBUTION
After the assessment above, also output a [CLAIMS] block: a JSON array classifying the load-bearing sentences you wrote, so a lawyer can see at a glance what's grounded in the case data above versus your own inference.

For each entry:
- "text": an exact, verbatim substring copied character-for-character from the assessment above — never paraphrase or summarize it. This is matched back against the text, so it must match exactly.
- "category": one of "GROUNDED" (directly based on a specific item in [Legal Issues], [Evidence & Timeline], [Contradictions], [Weaknesses], [Witnesses], or [Damages & Remedies] above), "INFERENCE" (a reasonable deduction you made that is not directly one of those items), or "UNSUPPORTED" (a claim included for completeness that is not actually backed by the data given).
- "sourceLabel": for GROUNDED only, the exact label/name/excerpt of the specific item above that it is based on (e.g. one of the [Weaknesses] bullets verbatim, or a witness name). Null for INFERENCE and UNSUPPORTED.

Cover only load-bearing factual/legal claims — not every sentence (skip connective prose, headers, and rhetorical framing). Cap at 30 entries.

[CLAIMS]
[{"text": "...", "category": "GROUNDED", "sourceLabel": "..."}]
[/CLAIMS]
`;
}

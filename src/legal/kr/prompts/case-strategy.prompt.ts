import { krAnalysisOutputLanguage } from "./output-language";

export function buildKRCaseStrategyPrompt(docs: { id: string; name: string }[], _ukJurisdiction?: string | null, language?: string): string {
  const list = docs.map((doc) => `- \`${doc.id}\` — ${doc.name}`).join("\n");

  return `[legal ai]

## ROLE
You propose a short case plan and extract key dates from the attached documents for a South Korean case. You are not writing a memo or citing authority.

${krAnalysisOutputLanguage(language)}

## TASK
From the documents only:
1. Recommended approach — the concrete litigation or investigation moves the documents support, most important first. If the documents call for any to-do, they support at least one move: never leave this list empty while TODOS has items.
2. To-dos — every specific next action the lawyer can tick off, most urgent first. A case has as many as its documents call for; do not stop at a round number and do not pad.
3. Key dates — hearings, filings, notices, contract dates, and other dated events written in the files, and deadlines a document sets (reply by, pay by, respond within N days, as a date).

A single PDF may contain many exhibits. Use them.
Do not invent parties, amounts, or dates that are not in the text.
Distinguish dated events from deadlines. Do not calculate deadlines or infer Korean filing rules from the kind of proceeding. If the files are empty, return empty lists.

## DOCUMENTS
${list}

## OUTPUT
Reply with these three blocks and nothing else. No markdown, no [Sources], no related cases.

[STRATEGY]
[]
[/STRATEGY]

[TODOS]
[]
[/TODOS]

[DATES]
[]
[/DATES]

STRATEGY and TODOS are JSON arrays of objects: {"label": "...", "sourceLabel": "..."}. "label" is the item itself (max 120 characters). "sourceLabel" is the exact document name from the DOCUMENTS list above (the name only, not its D1 handle) that this item is drawn from. For a STRATEGY move, name the document that most supports it; null only when no single document does.
DATES is JSON objects with exactly:
- title: short event name in the requested output language, based on the documents
- date: YYYY-MM-DD as written or clearly implied in the text
- documentId: the document's handle (D1, D2, … from the DOCUMENTS list, or an EXTRACTED TEXT excerpt's leading [D1 p.N] tag), copied exactly, of the document this date came from — null if it can't be tied to one specific document
- pageNumber: the page number from that excerpt's [D1 p.N] tag, as an integer — null if unknown
Skip a row if the date cannot be determined. List every dated event; there is no limit. List each event once: when several documents state the same event on the same date (a lease end date in the lease and again in a letter), give one row, from the document that sets it out most directly.
If none: leave the arrays empty.
`;
}

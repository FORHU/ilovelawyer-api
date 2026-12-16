import type { CaseMissingEvidence, Document } from "@prisma/client";
import { CLIENT_INTAKE_EVIDENCE_NOTE } from "../constants/missing-evidence.constants";

export type ProofGap = Pick<CaseMissingEvidence, "id" | "caseId" | "notes" | "label" | "status" | "clientDismissedAt" | "filledByDocumentId" | "filledAt" | "filledViaIntake">;
type ProofDocument = Pick<Document, "id" | "caseId" | "name" | "createdAt" | "evidenceSuggestionId" | "documentType"> & { confirmedNote: string | null };

const CONNECTIVES = new Set("a an the of for from with my your original copy ang ng mga sa iyong".split(" "));
const ALIASES: ReadonlyMap<string, string> = new Map(Object.entries({
  receipts: "receipt", resibo: "receipt", 영수증: "receipt", deposito: "deposit", 보증금: "deposit",
  payments: "payment", bayad: "payment", pagbabayad: "payment", 납부: "payment", 지급: "payment",
  evidence: "proof", patunay: "proof", 증빙: "proof", emails: "email", messages: "message",
  agreements: "agreement", contracts: "contract", invoices: "invoice", statements: "statement", payslips: "payslip",
  requesting: "request", requested: "request",
}));
// An email or a request *about* a receipt is a different item. Extra names, places and dates in
// a filename are fine, but a different kind of document mustn't fill the card.
const DOCUMENT_KINDS = new Set("agreement contract email form invoice letter message note notice receipt request statement template".split(" "));
const GENERIC_NAMES = new Set(["document", "file", "photo", "proof", "receipt", "scan"]);

function proofTerms(text: string): Set<string> {
  const words = text.normalize("NFKC").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()
    .replace(/(보증금|영수증)/gu, " $1 ").match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = new Set(words.filter(w => !CONNECTIVES.has(w)).map(w => ALIASES.get(w) ?? w));
  // A receipt and proof of payment name the same artifact. Keep its subject (deposit, rent,
  // cleaning, etc.) so a different payment's receipt cannot fill the suggestion.
  if (terms.has("receipt") || (terms.has("proof") && terms.has("payment"))) {
    terms.delete("payment");
    terms.delete("proof");
    terms.add("receipt");
  }
  return terms;
}

function identifiesProof(title: Set<string>, name: Set<string>): boolean {
  if (!title.size || (title.size === 1 && name.size !== 1)) return false;
  if (name.size === 1 && GENERIC_NAMES.has([...name][0])) return false;
  for (const term of title) if (!name.has(term)) return false;
  for (const term of name) if (DOCUMENT_KINDS.has(term) && !title.has(term)) return false;
  return true;
}

/** A caption can identify the file ("This is my deposit receipt."). Only compare the entire
 * title clause, never search the note for a mention of something the client may still need. */
function captionTitle(note: string | null): string | null {
  if (!note) return null;
  const title = note.trim().replace(/\.\s+It (?:shows|records|confirms)\b[^.!?]*\.?$/iu, "")
    .replace(/[.。]$/u, "").replace(/(?:입니다|이에요|예요)$/u, "")
    .replace(/^(?:(?:this|it) is|it's|ito (?:ang|ay))\s+/iu, "")
    .replace(/^(?:(?:a|my|the)\s+)?(?:photo|scan|copy) of\s+/iu, "");
  return /[.!?;:\n。？！]|^(?:for|of|from|with|about|regarding|ng|sa)\b/iu.test(title) ? null : title;
}

/** Project intake suggestions over the case's active, confirmed documents (oldest first). Keep
 * explicit links first and calculate descriptive matches afresh, including on cases saved before
 * matching existed. Dismissal, removal and a competing suggestion are respected on every read. */
export function withClientProof<T extends ProofGap>(rows: T[], documents: ProofDocument[]): T[] {
  const active = new Map(documents.map(d => [d.id, d]));
  const claimed = new Set<string>();
  const suggestions = rows.filter(r => r.notes === CLIENT_INTAKE_EVIDENCE_NOTE);
  const matches = new Map<string, ProofDocument>();
  const byCase = new Map<string, { row: T; title: Set<string> }[]>();
  for (const row of rows) {
    const current = row.filledByDocumentId && active.get(row.filledByDocumentId);
    if (current && current.caseId === row.caseId && (!current.evidenceSuggestionId || current.evidenceSuggestionId === row.id)) {
      claimed.add(current.id);
      matches.set(row.id, current);
    }
  }
  for (const row of suggestions) {
    const cards = byCase.get(row.caseId) ?? [];
    cards.push({ row, title: proofTerms(row.label) });
    byCase.set(row.caseId, cards);
  }
  // Several confirmed drafts can explicitly designate the same suggestion.
  for (const doc of documents) {
    if (doc.evidenceSuggestionId && !matches.has(doc.evidenceSuggestionId)) {
      const cards = doc.caseId && byCase.get(doc.caseId);
      if (cards && cards.some(c => c.row.id === doc.evidenceSuggestionId)) matches.set(doc.evidenceSuggestionId, doc);
    }
  }
  for (const doc of documents) {
    if (!doc.caseId || doc.evidenceSuggestionId || claimed.has(doc.id)) continue;
    const filename = proofTerms(doc.name.replace(/\.[a-z0-9]{1,6}$/iu, ""));
    const descriptions = [doc.documentType, captionTitle(doc.confirmedNote)]
      .filter((value): value is string => !!value).map(proofTerms);
    const candidates = byCase.get(doc.caseId)?.filter(({ title }) => identifiesProof(title, filename)
      || descriptions.some(name => name.size === title.size && identifiesProof(title, name)));
    if (candidates?.length !== 1) continue;
    const { row } = candidates[0];
    if (row.status === "OPEN" && !row.clientDismissedAt && !matches.has(row.id)) matches.set(row.id, doc);
  }
  return rows.map(row => {
    if (row.notes !== CLIENT_INTAKE_EVIDENCE_NOTE) return row;
    const doc = matches.get(row.id);
    if (row.filledByDocumentId === (doc?.id ?? null)) return row;
    return { ...row, filledByDocumentId: doc?.id ?? null, filledAt: doc?.createdAt ?? null, filledViaIntake: !!doc };
  });
}

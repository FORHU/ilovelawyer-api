// The client app's case map (GET /api/client/cases/:caseId/map): every document, photo, missing item and
// date on the case as one list of items, each with a status the Graph tab colours it by, plus graphify's
// links between documents. Pure: the service gathers the rows, this decides what the client sees.

export type CaseMapKind = "doc" | "photo" | "date" | "missing";
export type CaseMapStatus = "need" | "new" | "seen" | "missing" | "none";
export type CaseMapSource = "upload" | "email" | "intake" | "lawyer";
export type CaseMapGraphState = "ready" | "building" | "disabled" | "error";

export interface CaseMapItem {
  id: string;
  kind: CaseMapKind;
  title: string;
  /** ISO. Upload time, the day a date falls on, or when a missing item was asked for. */
  date: string | null;
  /** ISO, when the item came into the case; null where the API keeps no time for it. */
  addedAt: string | null;
  status: CaseMapStatus;
  source: CaseMapSource;
  people: string[];
  /** Pages for a document, 0 otherwise. */
  parts: number;
  quote: string | null;
  documentId: string | null;
}

export interface CaseMapLink {
  id: string;
  source: string;
  target: string;
  kind: string;
  weight: number;
}

export interface CaseMap {
  items: CaseMapItem[];
  links: CaseMapLink[];
  graph: CaseMapGraphState;
  previousVisitAt: string | null;
}

export interface CaseMapInput {
  documents: { id: string; name: string; mimeType: string | null; pageCount: number | null; uploadedAt: Date; evidenceSource: string | null; note: string | null }[];
  missing: { id: string; label: string; detail: string | null; createdAt: Date; status: string; filledByDocumentId: string | null; clientDismissedAt: Date | null }[];
  /** The client's timeline as the Timeline tab shows it; only dates known to the day go on the map. */
  dates: { id: string; title: string; date: string | null; datePrecision: string; explanation: string | null; source: CaseMapSource; addedAt: Date | null }[];
  graph: { state: CaseMapGraphState; edges: { id: string; source: string; target: string; kind: string; weight: number }[]; people: Map<string, string[]> };
  /** The client's own last map visit, before this one. */
  lastVisitAt: Date | null;
  /** The latest time anyone other than the client opened the case (a lawyer on it). */
  lawyerOpenedAt: Date | null;
}

/** A date this many days ahead, or nearer, needs the client. */
export const NEED_WITHIN_DAYS = 7;
export const QUOTE_MAX = 160;
const DAY_MS = 86_400_000;
const STATUS_RANK: CaseMapStatus[] = ["missing", "need", "new", "seen", "none"];

/** The first sentence, cut on a word to at most QUOTE_MAX characters (the cut ends in an ellipsis). */
export function quoteOf(text: string | null | undefined): string | null {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return null;
  const sentence = clean.match(/^.+?[.!?](?=\s|$)/)?.[0] ?? clean;
  if (sentence.length <= QUOTE_MAX) return sentence;
  const room = sentence.slice(0, QUOTE_MAX - 1);
  const space = room.lastIndexOf(" ");
  return `${(space > 0 ? room.slice(0, space) : room).replace(/[\s,;:]+$/, "")}…`;
}

/** True for a time zone this server knows (an IANA name such as "Asia/Manila"). */
export function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Whole days from today, in `timeZone`, to a YYYY-MM-DD date. An unknown zone counts in UTC. */
function daysUntil(day: string, now: Date, timeZone: string): number {
  const zone = isTimeZone(timeZone) ? timeZone : "UTC";
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  return Math.round((Date.parse(`${day}T00:00:00.000Z`) - Date.parse(`${today}T00:00:00.000Z`)) / DAY_MS);
}

function strongest(...statuses: (CaseMapStatus | false)[]): CaseMapStatus {
  const present = statuses.filter((s): s is CaseMapStatus => !!s);
  return STATUS_RANK.find((s) => present.includes(s)) ?? "none";
}

/** `timeZone` is the client's own, so "7 days away" matches the countdown on their card. */
export function buildCaseMap(input: CaseMapInput, now: Date, timeZone = "UTC"): Omit<CaseMap, "previousVisitAt"> {
  const after = (a: Date | null, b: Date | null) => !!a && !!b && a.getTime() > b.getTime();
  const freshness = (addedAt: Date | null): (CaseMapStatus | false)[] => [
    after(addedAt, input.lastVisitAt) && "new",
    after(input.lawyerOpenedAt, addedAt) && "seen",
  ];

  const documents: CaseMapItem[] = input.documents.map((d) => ({
    id: `doc:${d.id}`,
    kind: d.mimeType?.startsWith("image/") ? "photo" : "doc",
    title: d.name,
    date: d.uploadedAt.toISOString(),
    addedAt: d.uploadedAt.toISOString(),
    status: strongest(...freshness(d.uploadedAt)),
    source: d.evidenceSource === "GMAIL" ? "email" : "upload",
    people: input.graph.people.get(d.id) ?? [],
    parts: d.pageCount ?? 0,
    quote: quoteOf(d.note),
    documentId: d.id,
  }));

  const missing: CaseMapItem[] = input.missing
    .filter((m) => m.status === "OPEN" && !m.filledByDocumentId && !m.clientDismissedAt)
    .map((m) => ({
      id: `missing:${m.id}`,
      kind: "missing",
      title: m.label,
      date: m.createdAt.toISOString(),
      addedAt: m.createdAt.toISOString(),
      status: "missing",
      source: "intake",
      people: [],
      parts: 0,
      quote: quoteOf(m.detail),
      documentId: null,
    }));

  const dates: CaseMapItem[] = input.dates
    .filter((d) => d.datePrecision === "DAY" && !!d.date)
    .map((d) => {
      const left = daysUntil(d.date!, now, timeZone);
      return {
        id: `date:${d.id}`,
        kind: "date",
        title: d.title,
        date: `${d.date}T00:00:00.000Z`,
        addedAt: d.addedAt?.toISOString() ?? null,
        status: strongest(left >= 0 && left <= NEED_WITHIN_DAYS && "need", ...freshness(d.addedAt)),
        source: d.source,
        people: [],
        parts: 0,
        quote: quoteOf(d.explanation),
        documentId: null,
      };
    });

  const onMap = new Set(input.documents.map((d) => d.id));
  const links = input.graph.edges
    .filter((e) => onMap.has(e.source) && onMap.has(e.target))
    .map((e) => ({ id: e.id, source: `doc:${e.source}`, target: `doc:${e.target}`, kind: e.kind, weight: e.weight }));

  return { items: [...documents, ...missing, ...dates], links, graph: input.graph.state };
}

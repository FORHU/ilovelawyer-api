/** The client app's case map: which items show, what status each gets, and which links survive. Pure. */
import { expect } from "chai";
import { describe, it } from "mocha";
import { buildCaseMap, quoteOf, type CaseMapInput } from "../src/utils/case-map";

const NOW = new Date("2026-12-16T09:00:00.000Z");
const at = (iso: string) => new Date(`${iso}T08:00:00.000Z`);

function input(over: Partial<CaseMapInput> = {}): CaseMapInput {
  return {
    documents: [],
    missing: [],
    dates: [],
    graph: { state: "ready", edges: [], people: new Map() },
    lastVisitAt: null,
    lawyerOpenedAt: null,
    ...over,
  };
}
const doc = (id: string, over: Partial<CaseMapInput["documents"][number]> = {}) => ({
  id, name: `${id}.pdf`, mimeType: "application/pdf", pageCount: 3, uploadedAt: at("2026-12-10"), evidenceSource: null, note: null, ...over,
});
const gap = (id: string, over: Partial<CaseMapInput["missing"][number]> = {}) => ({
  id, label: "Tenancy agreement", detail: "The signed copy. Both pages.", createdAt: at("2026-12-12"), status: "OPEN", filledByDocumentId: null, clientDismissedAt: null, ...over,
});
const day = (id: string, date: string | null, over: Partial<CaseMapInput["dates"][number]> = {}) => ({
  id, title: "Hearing", date, datePrecision: date ? "DAY" : "UNKNOWN", explanation: null, source: "lawyer" as const, addedAt: at("2026-12-01"), ...over,
});
const statusOf = (map: ReturnType<typeof buildCaseMap>, id: string) => map.items.find((i) => i.id === id)?.status;

describe("case map", () => {
  it("an image document is a photo, a PDF is a doc, ids are doc:<id>", () => {
    const map = buildCaseMap(input({ documents: [doc("a"), doc("b", { mimeType: "image/jpeg", pageCount: null })] }), NOW);
    expect(map.items.map((i) => [i.id, i.kind, i.parts])).to.deep.equal([["doc:a", "doc", 3], ["doc:b", "photo", 0]]);
    expect(map.items[0]).to.include({ documentId: "a", source: "upload", date: "2026-12-10T08:00:00.000Z" });
  });

  it("a Gmail import comes from email", () => {
    expect(buildCaseMap(input({ documents: [doc("a", { evidenceSource: "GMAIL" })] }), NOW).items[0].source).to.equal("email");
  });

  it("a filled or dismissed missing item is left out; an open one is missing", () => {
    const map = buildCaseMap(input({
      missing: [gap("open"), gap("filled", { filledByDocumentId: "d1" }), gap("no", { clientDismissedAt: at("2026-12-13") }), gap("done", { status: "RESOLVED" })],
    }), NOW);
    expect(map.items.map((i) => i.id)).to.deep.equal(["missing:open"]);
    expect(map.items[0]).to.include({ kind: "missing", status: "missing", source: "intake", quote: "The signed copy." });
  });

  it("a date with no day is left out", () => {
    const map = buildCaseMap(input({ dates: [day("none", null), day("month", "2026-12", { datePrecision: "MONTH" }), day("ok", "2026-12-30")] }), NOW);
    expect(map.items.map((i) => i.id)).to.deep.equal(["date:ok"]);
  });

  it("a date within 7 days is need", () => {
    const map = buildCaseMap(input({ dates: [day("in6", "2026-12-22"), day("in7", "2026-12-23"), day("in8", "2026-12-24"), day("past", "2026-12-10"), day("today", "2026-12-16")] }), NOW);
    expect(["in6", "in7", "in8", "past", "today"].map((id) => statusOf(map, `date:${id}`))).to.deep.equal(["need", "need", "none", "none", "need"]);
  });

  it("counts days to a date in the client's own time zone", () => {
    // 07:00 on Sunday 20 December in Manila, still the 19th in UTC: the 27th is 7 days away there, 8 in UTC.
    const early = new Date("2026-12-19T23:00:00.000Z");
    const dates = [day("week", "2026-12-27")];
    expect(statusOf(buildCaseMap(input({ dates }), early, "Asia/Manila"), "date:week")).to.equal("need");
    expect(statusOf(buildCaseMap(input({ dates }), early), "date:week")).to.equal("none");
    expect(statusOf(buildCaseMap(input({ dates }), early, "Not/AZone"), "date:week")).to.equal("none");
  });

  it("new needs a previous visit", () => {
    const fresh = doc("a", { uploadedAt: at("2026-12-16") });
    expect(statusOf(buildCaseMap(input({ documents: [fresh] }), NOW), "doc:a")).to.equal("none");
    expect(statusOf(buildCaseMap(input({ documents: [fresh], lastVisitAt: at("2026-12-15") }), NOW), "doc:a")).to.equal("new");
  });

  it("seen follows the lawyer's last open", () => {
    expect(statusOf(buildCaseMap(input({ documents: [doc("a")], lawyerOpenedAt: at("2026-12-11") }), NOW), "doc:a")).to.equal("seen");
    expect(statusOf(buildCaseMap(input({ documents: [doc("a")], lawyerOpenedAt: at("2026-12-09") }), NOW), "doc:a")).to.equal("none");
  });

  it("status priority: missing over need over new over seen over none", () => {
    const map = buildCaseMap(input({
      dates: [day("soon", "2026-12-18", { addedAt: at("2026-12-16") })],
      documents: [doc("a", { uploadedAt: at("2026-12-16") })],
      lastVisitAt: at("2026-12-15"),
      lawyerOpenedAt: NOW,
    }), NOW);
    expect(statusOf(map, "date:soon")).to.equal("need");
    expect(statusOf(map, "doc:a")).to.equal("new");
  });

  it("a date with no stored time is never new or seen", () => {
    const map = buildCaseMap(input({ dates: [day("x", "2027-02-01", { addedAt: null })], lastVisitAt: at("2026-12-01"), lawyerOpenedAt: NOW }), NOW);
    expect(map.items[0]).to.include({ status: "none", addedAt: null });
  });

  it("links keep only items on the map and get doc: ids", () => {
    const edges = [{ id: "ab", source: "a", target: "b", kind: "SIMILAR_CONTENT", weight: 0.7 }, { id: "ax", source: "a", target: "gone", kind: "DUPLICATE", weight: 1 }];
    const map = buildCaseMap(input({ documents: [doc("a"), doc("b")], graph: { state: "ready", edges, people: new Map([["a", ["Han"]]]) } }), NOW);
    expect(map.links).to.deep.equal([{ id: "ab", source: "doc:a", target: "doc:b", kind: "SIMILAR_CONTENT", weight: 0.7 }]);
    expect(map.items[0].people).to.deep.equal(["Han"]);
    expect(map.graph).to.equal("ready");
  });

  it("quote is the first sentence, cut at 160 characters on a word boundary", () => {
    expect(quoteOf("Paid in cash. Then later more.")).to.equal("Paid in cash.");
    expect(quoteOf("  ")).to.equal(null);
    const long = quoteOf(`${"word ".repeat(60)}end.`)!;
    expect(long.length).to.be.at.most(160);
    expect(long.endsWith("word…")).to.equal(true);
  });
});

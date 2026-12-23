/** Timeline events the reader words differently from one read to the next (#916): within one read,
 * and between a new read and the events kept from the last one. Pure functions, no DB. */
import { expect } from "chai";
import { describe, it } from "mocha";
import { MAX_LIST, parseIntakeReply, type IntakeMessageInput, type ParsedIntake } from "../src/utils/client-intake-extract";
import { retainSourcedIntake } from "../src/utils/client-intake-retention";
import { mergeSameEvents, sameTimelineEvent, similarEventWording } from "../src/utils/intake-timeline-merge";
import type { CaseIntake, IntakeEvent, IntakeSource } from "../src/types/client-intake";

const said = (messageId: string): IntakeSource => ({ kind: "CLIENT", messageId, documentId: null, documentName: null, page: null });
const event = (id: string, text: string, date: string | null, ...messages: string[]): IntakeEvent =>
  ({ id, text, date, datePrecision: date ? "DAY" : "UNKNOWN", sources: messages.map(said) });

function emptyRead(timeline: IntakeEvent[]): ParsedIntake {
  return { summary: null, people: [], timeline, facts: [], goals: [], concerns: [], questionsForLawyer: [], deadlines: [], relationship: [],
    roleAndTerms: [], reasonGiven: [], currentStatus: [], missing: [], conflicts: [], storySoFar: [], suggestedTitle: null, suggestedAreas: [] };
}
const priorWith = (timeline: IntakeEvent[]) => ({ timeline } as unknown as CaseIntake);
const messages = ["m1", "m2", "m3"];
function retain(read: IntakeEvent[], prior: IntakeEvent[], unchanged = messages) {
  const parsed = emptyRead(read);
  retainSourcedIntake(parsed, priorWith(prior), new Set(unchanged), [], messages);
  return parsed.timeline;
}

describe("one timeline event in different words (#916)", () => {
  describe("sameTimelineEvent", () => {
    it("matches rewordings of one event from the same message on the same date", () => {
      const joined = event("a", "The client joined the workplace.", "2023-06-01", "m1");
      for (const text of ["The client joined the design agency.", "The client joined on 1 June 2023.", "The client joined the employment on 1 June 2023."]) {
        expect(sameTimelineEvent(joined, event("b", text, "2023-06-01", "m1")), text).to.equal(true);
      }
    });

    it("matches the undated text-message event in its three wordings", () => {
      const texts = [
        "The client received a text on the evening of the 20th telling them not to come in from next week.",
        "The client received the text in the evening telling them not to come in from the following week.",
        "The CEO told the client by text not to come in from next week.",
      ];
      expect(mergeSameEvents(texts.map((text, i) => event(String(i), text, null, "m2")))).to.have.length(1);
    });

    it("keeps two different events on the same day from the same message apart", () => {
      expect(sameTimelineEvent(event("a", "The client joined the company.", "2023-06-01", "m1"),
        event("b", "The client signed an employment contract.", "2023-06-01", "m1"))).to.equal(false);
    });

    it("needs the same date and a shared source", () => {
      const joined = event("a", "The client joined the company.", "2023-06-01", "m1");
      expect(sameTimelineEvent(joined, event("b", "The client joined the agency.", "2023-07-01", "m1"))).to.equal(false);
      expect(sameTimelineEvent(joined, event("b", "The client joined the agency.", "2023-06-01", "m2"))).to.equal(false);
      expect(sameTimelineEvent(joined, event("b", "The client joined the agency.", null, "m1"))).to.equal(false);
    });

    it("treats a statement and its negation as different", () => {
      expect(similarEventWording("The client was paid for May.", "The client was not paid for May.")).to.equal(false);
    });

    it("matches an event the client told again in a later message only when the words mostly match", () => {
      const joined = event("a", "The client joined the design agency.", "2023-06-01", "m1");
      expect(sameTimelineEvent(joined, event("b", "The client joined on 1 June 2023.", "2023-06-01", "m3"))).to.equal(true);
      expect(sameTimelineEvent(joined, event("b", "The client left the design agency.", "2023-06-01", "m3"))).to.equal(false);
      const told = event("c", "The CEO told the client by text not to come in from next week.", null, "m1");
      expect(sameTimelineEvent(told, event("d", "The CEO told the client by text not to come in next week.", null, "m3"))).to.equal(true);
      expect(sameTimelineEvent(told, event("d", "The client received a text in the evening.", null, "m3"))).to.equal(false);
    });

    it("leaves Filipino particles out, so only the words that carry the event count", () => {
      const borrowed = event("a", "Nangutang ang kliyente sa barangay.", "2025-12-01", "m1");
      expect(sameTimelineEvent(borrowed, event("b", "Nangutang ang kliyente ng ₱20,000 noong 1 Disyembre 2025.", "2025-12-01", "m1"))).to.equal(true);
      expect(sameTimelineEvent(borrowed, event("b", "Pumirma ang kliyente ng kasunduan.", "2025-12-01", "m1"))).to.equal(false);
      expect(similarEventWording("Nagbayad ang kliyente sa barangay.", "Hindi nagbayad ang kliyente sa barangay.")).to.equal(false);
    });

    it("compares Korean wordings by syllable pairs, ignoring the client and the date", () => {
      expect(similarEventWording("의뢰인은 디자인 회사에 입사했다.", "의뢰인은 2023년 6월 1일에 입사했다.")).to.equal(true);
      expect(similarEventWording("의뢰인은 디자인 회사에 입사했다.", "의뢰인은 근로계약서에 서명했다.")).to.equal(false);
    });
  });

  describe("parseIntakeReply", () => {
    const chat: IntakeMessageInput[] = [{ id: "u1", role: "user", text: "I joined the design agency on 1 June 2023 and signed my contract that day.", at: new Date("2026-12-01") }];
    it("gives a reworded event once, with every source, and keeps a different same-day event", () => {
      const parsed = parseIntakeReply(JSON.stringify({ summary: null, timeline: [
        { text: "The client joined the workplace.", date: "2023-06-01", datePrecision: "DAY", sources: ["M1"] },
        { text: "The client joined the design agency.", date: "2023-06-01", datePrecision: "DAY", sources: ["M1"] },
        { text: "The client signed an employment contract.", date: "2023-06-01", datePrecision: "DAY", sources: ["M1"] },
      ] }), [], chat);
      expect(parsed!.timeline.map(e => e.text)).to.deep.equal(["The client joined the workplace.", "The client signed an employment contract."]);
    });
  });

  describe("retainSourcedIntake", () => {
    it("folds a kept event into this read's new wording instead of adding a second row", () => {
      const timeline = retain([event("new", "The client joined on 1 June 2023.", "2023-06-01", "m1")],
        [event("old", "The client joined the workplace.", "2023-06-01", "m1", "m2")]);
      expect(timeline.map(e => e.text)).to.deep.equal(["The client joined on 1 June 2023."]);
      expect(timeline[0]!.sources.map(s => s.messageId)).to.deep.equal(["m1", "m2"]);
    });

    it("cleans up copies an earlier read stored, even when this read leaves the event out", () => {
      const stored = [
        event("a", "The client joined the workplace.", "2023-06-01", "m1"),
        event("b", "The client joined the design agency.", "2023-06-01", "m1"),
        event("c", "The client joined on 1 June 2023.", "2023-06-01", "m1", "m3"),
        event("d", "The client joined the employment on 1 June 2023.", "2023-06-01", "m1"),
      ];
      const timeline = retain([event("x", "The client was dismissed by text.", null, "m2")], stored);
      expect(timeline.map(e => e.text)).to.have.members(["The client joined the workplace.", "The client was dismissed by text."]);
      expect(timeline.find(e => e.id === "a")!.sources.map(s => s.messageId)).to.deep.equal(["m1", "m3"]);
    });

    it("doesn't grow a new copy each time the reader rewords an event", () => {
      let stored: IntakeEvent[] = [];
      for (const [i, text] of ["The client joined the workplace.", "The client joined the design agency.", "The client joined on 1 June 2023."].entries()) {
        stored = retain([event(String(i), text, "2023-06-01", "m1")], stored);
      }
      expect(stored).to.have.length(1);
    });

    it("folds an event the client repeated in a later message into this read", () => {
      const timeline = retain([event("new", "The client joined on 1 June 2023.", "2023-06-01", "m3")],
        [event("old", "The client joined the design agency.", "2023-06-01", "m1")]);
      expect(timeline.map(e => e.text)).to.deep.equal(["The client joined on 1 June 2023."]);
      expect(timeline[0]!.sources.map(s => s.messageId)).to.deep.equal(["m3", "m1"]);
    });

    it("keeps a different event on the same date from the same message", () => {
      const timeline = retain([event("new", "The client joined the company.", "2023-06-01", "m1")],
        [event("old", "The client signed an employment contract.", "2023-06-01", "m1")]);
      expect(timeline.map(e => e.text)).to.have.members(["The client joined the company.", "The client signed an employment contract."]);
    });

    it("still drops a kept event whose message changed", () => {
      const timeline = retain([], [event("old", "The client joined the company.", "2023-06-01", "m1")], ["m2", "m3"]);
      expect(timeline).to.deep.equal([]);
    });

    it("keeps the merged timeline within the list limit", () => {
      const old = Array.from({ length: MAX_LIST }, (_, i) => event(`o${i}`, `Old event ${i}`, `2020-${String(Math.floor(i / 28) + 1).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")}`, "m1"));
      const read = Array.from({ length: 5 }, (_, i) => event(`n${i}`, `New thing ${i}`, null, "m2"));
      expect(retain(read, old)).to.have.length(MAX_LIST);
    });
  });
});

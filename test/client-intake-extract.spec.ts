/** Pure-function tests for ClientIntakeSvc's extraction half (src/utils/client-intake-extract.ts):
 * the reply parser resolves every cited handle against the real documents/messages this run was
 * built from, drops anything that doesn't resolve, drops a sourceless item, and requires at least
 * two surviving sources for a conflict. No DB, no Chat Wonder call. */
import { expect } from "chai";
import { reviewPartyRoles } from "../src/services/intake-party-review";
import { supersededAccountItems } from "../src/services/intake-account-review";
import { describe, it } from "mocha";

import { parseIntakeReply, buildIntakePrompt, caseDetailsBlock, caseDetailsPeople, deriveFormFields, mergeCaseParticipants, readinessBlock, fitsOutputLanguage, withoutMisfitLanguage, parseIntakeReply as parseReplyForLanguage, mergeSameEntities, normaliseEntityName, type IntakeMessageInput } from "../src/utils/client-intake-extract";
import type { CaseDoc } from "../src/utils/case-document-handles";
import type { IntakeDocumentInput } from "../src/utils/client-intake-extract";
import type { CaseIntake } from "../src/types/client-intake";
import { applyFactEdits, parseTurn, type QuestionTurn } from "../src/utils/client-question-turn";

describe("a representative and the parties to the dispute", () => {
  it("only revises a case-form role from a correction that names the participant in the client's own account", async () => {
    const note = "Cedar is a shop name. Birch Ltd is the company claiming against me.";
    const changes: string[] = [];
    await reviewPartyRoles([{ name: "Cedar" }, { name: "Birch Ltd" }, { name: "Kim" }], [note, "Kim was an agent."], [note],
      async () => JSON.stringify({ roles: [
        { name: "Cedar", kind: "other", evidence: "Cedar is a shop name.", correctionQuote: "Cedar is a shop name." },
        { name: "Birch Ltd", kind: "opponent", evidence: note, correctionQuote: "Birch Ltd is the company claiming against me." },
        { name: "Kim", kind: "other", evidence: "Kim was an agent.", correctionQuote: "Kim was an agent." },
      ] }), (name, role) => changes.push(name + "/" + role));
    expect(changes).to.deep.equal(["Cedar/other", "Birch Ltd/opponent"]);
  });

  it("withdraws earlier claims only against a later client passage and preserves independent documents", async () => {
    const account = ["Vale charged me £60.", "Vale was my last landlord and was not involved."].map((text, i) => ({ id: String(i), role: "user" as const, text, at: new Date(i) }));
    const source = { kind: "CLIENT" as const, messageId: "0", documentId: null, documentName: null, page: null };
    const old = { id: "old", text: account[0]!.text, sources: [source] };
    const document = { ...old, id: "doc", sources: [{ ...source, kind: "DOCUMENT" as const, messageId: null, documentId: "f" }] };
    const newer = { ...old, id: "new", sources: [{ ...source, messageId: "1" }] };
    const ids = await supersededAccountItems([old, document, newer], account, async () => JSON.stringify({
      withdrawn: [old, document, newer].map(item => ({ id: item.id, quote: account[1]!.text })),
    }));
    expect([...ids]).to.deep.equal(["old"]);
    const unverified = await supersededAccountItems([old], account, async () => '{"withdrawn":[{"id":"old","quote":"not their words"}]}');
    expect(unverified.size).to.equal(0);
  });
  it("merges one form entry with its sourced opponent and preserves a same-named witness", () => {
    const form = { id: "form", name: "민서", role: "Opposing party", text: "Opposing party", sources: [{ kind: "CASE_DETAILS" as const, messageId: null, documentId: null, documentName: null, page: null }] };
    const opponent = { ...form, id: "person", role: "임대인", kind: "opponent" as const, sources: [{ ...form.sources[0]!, kind: "CLIENT" as const, messageId: "m1" }] };
    const witness = { ...opponent, id: "witness", kind: "witness" as const };
    const people = mergeCaseParticipants([form, opponent, witness]);
    expect(people.map(p => p.id)).to.deep.equal(["person", "witness"]);
    expect(people[0]!.role).to.equal("임대인");
    expect(people[0]!.sources.map(s => s.kind)).to.deep.equal(["CLIENT", "CASE_DETAILS"]);
    expect(mergeCaseParticipants(people)).to.deep.equal(people);
  });
  it("accepts sourced roles, preserves a genuine individual claim and rejects an invented person or citation", async () => {
    const sources = ["Rook Ltd employed me. Quinn was its director. I am also claiming against Sol personally."];
    const candidates = ["Rook Ltd", "Quinn", "Sol", "Tess"].map(name => ({ name }));
    const roles = await reviewPartyRoles(candidates, sources, sources, async () => JSON.stringify({ roles: [
      { name: "Rook Ltd", kind: "opponent", evidence: "Rook Ltd employed me." },
      { name: "Quinn", kind: "other", evidence: "Quinn was its director." },
      { name: "Sol", kind: "opponent", evidence: "I am also claiming against Sol personally." },
      { name: "Tess", kind: "opponent", evidence: "Tess was their director." },
      { name: "A stranger", kind: "opponent", evidence: "A stranger" },
    ] }));
    expect([...roles]).to.deep.equal([["Rook Ltd", "opponent"], ["Quinn", "other"], ["Sol", "opponent"]]);
  });
});

const docs: IntakeDocumentInput[] = [
  { id: "doc-1", name: "Employment contract.pdf", extractionRevision: "v1", passages: [{ id: "contract-2", caseDocumentId: "doc-1",
    handle: "P1", pageNumber: 2, chunkIds: ["contract-2"], text: "Priya is the opposing party. £1,120 on the receipt." }] },
  { id: "doc-2", name: "Dismissal letter.pdf", extractionRevision: "v1", passages: [{ id: "letter-1", caseDocumentId: "doc-2",
    handle: "P2", pageNumber: 1, chunkIds: ["letter-1"], text: "Dismissal on 3 March 2026." }] },
];

const messages: IntakeMessageInput[] = [
  { id: "msg-1", role: "user", text: "I was dismissed on 3 March 2026.", at: new Date("2026-03-04T09:00:00Z") },
  { id: "msg-2", role: "ai", text: "Thanks, can you tell me who dismissed you?", at: new Date("2026-03-04T09:01:00Z") },
  { id: "msg-3", role: "user", text: "My manager, Priya.", at: new Date("2026-03-04T09:02:00Z") },
];

function reply(obj: unknown): string {
  return JSON.stringify(obj);
}

/** A parsed reading as the case file it becomes: what the reader returns, with the fields only a
 * saved file has (when it was made, its status, the update count, the readiness check). */
function caseFileOf(reading: Omit<CaseIntake, "generatedAt" | "status" | "updates" | "completeness">): CaseIntake {
  return { generatedAt: null, status: "READY", updates: { allowed: true, leftToday: 3 }, completeness: null, ...reading };
}

describe("Client intake extraction", () => {
  describe("parseIntakeReply", () => {
    it("shows the current amount from a correction in the case file while preserving the client's words", () => {
      const words = "he actually kept £385, not £350.";
      const terms = "£350 kept from the deposit";
      const account = [{ ...messages[0]!, text: terms }, { ...messages[0]!, id: "change", text: words }];
      const prior = parseIntakeReply(reply({ accountDetails: [{ kind: "amountInDispute", text: terms, sources: ["M1"] }] }), [], account)!;
      const intake = caseFileOf({ ...prior, formFields: deriveFormFields({ ...prior, typeOfAction: [], venue: null }) });
      const parsed = parseTurn(reply({ reply: "What was the reason?", edits: [{ detail: "terms", value: words, evidence: words }] }),
        words, "en", terms, "", true)!;
      const turn: QuestionTurn = { id: "conversation", question: "", why: "", answer: words, skipped: false, messageId: "change", edits: parsed.edits };
      const field = applyFactEdits(intake, [turn]).formFields.roleAndTerms;
      expect(field.map(i => i.text)).to.deep.equal(["£385 kept from the deposit"]);
      expect(field[0]!.sources.some(s => s.messageId === "change")).to.equal(true);
      expect(turn.answer).to.equal(words);
      expect(turn.edits?.[0]?.evidence).to.equal(words);
      // A plan already saved by the previous reader must produce the same row on reopen.
      turn.edits = [{ detail: "terms", value: words, evidence: words }];
      expect(applyFactEdits(intake, [turn]).formFields.roleAndTerms.map(i => i.text)).to.deep.equal(["£385 kept from the deposit"]);
    });

    it("projects the affirmed amount when a background reading quotes the entire correction", () => {
      const cases = [
        { earlier: "£350 kept from the deposit", words: "he actually kept £385, not £350.", expected: "£385 kept from the deposit" },
        { earlier: "보증금 35만 원 공제", words: "35만 원이 아니라 38만 원을 공제했어요.", expected: "보증금 38만 원 공제" },
        { earlier: "₱800 na kaltas", words: "₱900, hindi ₱800.", expected: "₱900 na kaltas" },
      ];
      for (const { earlier, words, expected } of cases) {
        const account = [{ ...messages[0]!, text: earlier }, { ...messages[0]!, id: "change", text: words }];
        const parsed = parseIntakeReply(reply({ accountDetails: [
          { kind: "amountInDispute", text: earlier, sources: ["M1"] },
          { kind: "amountInDispute", text: words, sources: ["M2"] },
        ] }), [], account)!;
        expect(parsed.roleAndTerms.map(item => item.text), words).to.deep.equal([expected]);
        expect(parsed.roleAndTerms[0]!.sources.some(source => source.messageId === "change")).to.equal(true);
        expect(account[1]!.text).to.equal(words);
      }
    });

    it("keeps an independent amount, its qualifications and the document's original reading", () => {
      const original = "£350 kept from the deposit";
      const payment = "£350 paid to the mover";
      const words = "he actually kept £385, not £350.";
      const account = [{ ...messages[0]!, text: original + ". " + payment }, { ...messages[0]!, id: "change", text: words }];
      const parsed = parseIntakeReply(reply({ accountDetails: [
        { kind: "amountInDispute", text: words, sources: ["M2"] },
        { kind: "amountInDispute", text: original, sources: ["M1"] },
        { kind: "actualPayment", text: payment, sources: ["M1"] },
        { kind: "amountInDispute", text: "£350 charged for cleaning", sources: ["D1"] },
      ] }), docs, account)!;
      expect(parsed.roleAndTerms.map(i => i.text)).to.deep.equal(["£385 kept from the deposit", payment, "£350 charged for cleaning"]);
      expect(parsed.roleAndTerms[0]!.sources.map(s => s.messageId)).to.deep.equal(["msg-1", "change"]);
      const different = "The mover actually paid £325, not £350, as compensation.";
      const other = parseIntakeReply(reply({ accountDetails: [
        { kind: "actualPayment", text: payment, sources: ["M1"] },
        { kind: "actualPayment", text: different, sources: ["M2"] },
      ] }), [], [account[0]!, { ...account[1]!, text: different }])!;
      expect(other.roleAndTerms.map(i => i.text)).to.deep.equal([payment, "The mover paid £325 as compensation"]);

      for (const terms of [[original, payment], [original]]) {
        const old = parseIntakeReply(reply({ roleAndTerms: terms.map(text => ({ text, sources: ["M1"] })),
          facts: [original, payment].map(text => ({ text, sources: ["M1"] })) }), [], account)!;
        const file = caseFileOf({ ...old, formFields: deriveFormFields({ ...old, typeOfAction: [], venue: null }) });
        const change: QuestionTurn = { id: "conversation", question: "", why: "", answer: words, skipped: false, messageId: "change",
          edits: [{ detail: "terms", value: words, evidence: words, replace: { before: "£350", after: "£385" } }] };
        for (let visit = 0; visit < 2; visit++) {
          applyFactEdits(file, [change]);
          expect(file.facts.map(item => item.text)).to.deep.equal(["£385 kept from the deposit", payment]);
          expect(file.facts[1]!.sources.map(s => s.messageId)).to.deep.equal(["msg-1"]);
        }
      }
    });

    it("uses a reviewed literal replacement when the correction is expressed across clauses", () => {
      const prior = "₱2,550 fee";
      const words = "₱2,550 ang una kong nasabi. Pagtingin ko sa kontrata, ₱2,775 pala.";
      const account = [{ ...messages[0]!, text: prior }];
      const parsed = parseIntakeReply(reply({ roleAndTerms: [{ text: prior, sources: ["M1"] }] }), [], account)!;
      const intake = caseFileOf({ ...parsed, formFields: deriveFormFields({ ...parsed, typeOfAction: [], venue: null }) });
      const turn: QuestionTurn = { id: "conversation", question: "", why: "", answer: words, skipped: false, messageId: "change",
        edits: [{ detail: "terms", value: words, evidence: words, replace: { before: "₱2,550", after: "₱2,775" } }] };
      expect(applyFactEdits(intake, [turn]).formFields.roleAndTerms.map(i => i.text)).to.deep.equal(["₱2,775 fee"]);
      expect(turn.answer).to.equal(words);
    });

    it("renders a correction with no prior label, preserving grammar, attribution and a separate amount", () => {
      for (const [words, expected] of [
        ["he actually kept £385, not £350.", "He kept £385"],
        ["I am owed £1,650.50, not £1,560.", "The speaker reports they are owed £1,650.50"],
        ["I have paid £165, not £150, after Jo said “I need proof”.", "The speaker reports they have paid £165 after Jo said “I need proof”"],
        ["Jo said “I paid £200, not £150.”", "Jo said “I paid £200, not £150.”"],
      ]) {
        const account = [{ ...messages[0]!, text: words! }];
        const parsed = parseIntakeReply(reply({ accountDetails: [{ kind: "amountInDispute", text: words, sources: ["M1"] }] }), [], account)!;
        expect(parsed.roleAndTerms.map(i => i.text)).to.deep.equal([expected]);
        expect(account[0]!.text).to.equal(words);
      }
      const opening = "£385 kept from wages";
      const correction = "he actually kept £385, not £350.";
      const account = [{ ...messages[0]!, text: opening }, { ...messages[0]!, id: "later", text: correction }];
      const parsed = parseIntakeReply(reply({ accountDetails: [
        { kind: "actualPayment", text: opening, sources: ["M1"] },
        { kind: "amountInDispute", text: correction, sources: ["M2"] },
      ] }), [], account)!;
      expect(parsed.roleAndTerms.map(i => i.text)).to.deep.equal([opening, "He kept £385"]);
    });
    it("resolves an unpaginated passage without accepting a page claimed by the reader", () => {
      const initial = docs[0]!;
      const passage = { ...initial.passages![0]!, pageNumber: null };
      const documents = [{ ...initial, passages: [passage] }];
      const cite = { passage: passage.handle, quote: passage.text };
      const parsed = parseIntakeReply(reply({ facts: [
        { text: passage.text, sources: [cite] },
        { text: "The receipt lists a separate fee on page 99.", sources: [{ ...cite, page: 99 }] },
      ] }), documents, messages);
      expect(parsed!.facts).to.have.length(1);
      expect(parsed!.facts[0]!.sources[0]).to.deep.include({ page: null, quote: passage.text, chunkIds: passage.chunkIds });
    });
    it("renders the summary as plain prose and preserves a road name or document reference that is a case fact", () => {
      const raw = "The road (M1) was closed (M1, M3). 접수 번호는 **KR8421**입니다(D1 p.1, D2 p.1).";
      expect(parseIntakeReply(reply({ summary: raw }), docs, messages)?.summary).to.equal("The road (M1) was closed. 접수 번호는 KR8421입니다.");
    });
    it("separates conversation about adding a document from a real case development in the same message", () => {
      for (const [preface, question, development] of [
        ["은행 내역을 보고 정정합니다.", "파일을 첨부해도 될까요?", "오늘 집주인이 보증금을 돌려줬어요."],
        ["After reviewing the statement, I'm correcting what I said.", "Can I attach the statement?", "The landlord returned the deposit."],
        ["Itatama ko ang nauna kong sinabi.", "Puwede ko bang i-upload ang kontrata bukas?", "Ibinalik ang deposito."],
        ["I checked the lease.", "Can I add the lease tomorrow?", "The landlord returned my deposit today."],
        ["계약서를 다시 확인했어요.", "문자 파일은 내일 올려도 될까요?", "오늘 집주인이 보증금을 돌려줬어요."],
        ["Tiningnan ko ang kontrata.", "Puwede ko bang i-upload ang kontrata bukas?", "Ibinalik na ng may-ari ang deposito."],
      ]) {
        const texts = [preface!, question!, development!];
        const account = [{ ...messages[0]!, text: texts.join(" ") }];
        const parsed = parseIntakeReply(reply({ accountDetails: texts.map(text => ({ kind: "laterDevelopment", text, sources: ["M1"] })) }), [], account)!;
        expect(parsed.currentStatus.map(item => item.text)).to.deep.equal([development]);
      }
    });

    it("carries an offer from the opening into the file, using only the client's cited words", () => {
      const offer = "They offered £200. I have received nothing.";
      const wages = "They withheld £520 in wages.";
      const account = [
        { ...messages[0]!, text: `${wages} I want my unpaid wages back. ${offer}` },
        { ...messages[1]!, text: "They paid £200." },
      ];
      const parsed = parseIntakeReply(reply({
        accountDetails: [
          { kind: "amountInDispute", text: wages, sources: ["M1"] },
          { kind: "originalTerms", text: "They offered £200.", sources: ["M1"] },
          { kind: "amountInDispute", text: "They withheld £520 and paid £200.", sources: ["M1"] },
          { kind: "offer", text: offer, sources: ["M1", "M2"] },
          { kind: "laterDevelopment", text: "They paid £200.", sources: ["M1", "M2"] },
        ],
        goals: [{ text: "Recover unpaid wages", sources: ["M1"] }],
      }), [], account)!;
      const fields = deriveFormFields({ ...parsed, typeOfAction: [], venue: null });
      expect(fields.currentStatus?.map((item) => [item.text, item.sources.map((s) => s.messageId)])).to.deep.equal([[offer, ["msg-1"]]]);
      expect(fields.roleAndTerms.map((item) => item.text)).to.deep.equal([wages]);
      expect(fields.clientGoals.map((item) => item.text)).to.deep.equal(["Recover unpaid wages"]);
    });

    it("checks each proposed opponent against the cited source and separates a home town from the incident", () => {
      const account = [{ ...messages[0]!, text: "Hello, I'm Mika. I live in York. My employer Vale Ltd dismissed me in Hull." }];
      const people = ["Mika", "Vale Ltd", "Fern Ltd"].map((name) => ({ name, kind: "opponent", sources: ["M1"] }));
      const extract = (text: string) => parseIntakeReply(reply({ people, incidentTown: [{ text, evidence: text, sources: ["M1"] }] }), [], account)!;
      expect(extract("York").incidentTown).to.be.null;
      const read = extract("Hull");
      expect(read.incidentTown?.text).to.equal("Hull");
      expect(deriveFormFields({ ...read, typeOfAction: [], venue: null }).opponents?.map((p) => p.name)).to.deep.equal(["Vale Ltd"]);
    });
    it("grounds Korean place names with particles and excludes the speaker and the assistant's suggestions from the other side", () => {
      const account = [
        { ...messages[0]!, text: "저는 김민지입니다. 대전에서 차가 고장났어요. 서울대병원으로 갔어요." },
        { ...messages[1]!, text: "이정수가 목격했나요?" },
      ];
      const people = [
        { name: "김민지", role: "opposing party", sources: ["M1"] },
        { name: "이정수", kind: "opponent", sources: ["M2"] },
      ];
      const extract = (town: string) => parseIntakeReply(reply({ people, incidentTown: [{ text: town, sources: ["M1"] }] }), [], account)!;
      expect(extract("대전").incidentTown?.text).to.equal("대전");
      expect(extract("서울").incidentTown).to.equal(null);
      expect(extract("대전").people.map((p) => [p.name, p.kind])).to.deep.equal([["김민지", "unknown"]]);
    });
    it("grounds the incident town in the client's message and guards an explicit self-introduction", () => {
      const account = [{ ...messages[0]!, text: "I'm Priya. My landlord, Mr Whitfield, kept £1,120 of my £1,450 deposit in Leeds. He gave no invoices." }];
      const people = [{ name: "Priya", role: "tenant", kind: "opponent", sources: ["M1"] }, { name: "Mr Whitfield", role: "landlord", kind: "opponent", sources: ["M1"] }];
      const extract = (town: string) => parseIntakeReply(reply({ people, incidentTown: [{ text: town, sources: ["M1"] }] }), [], account)!;
      const parsed = extract("Leeds");
      expect(parsed.people.map((p) => [p.name, p.kind])).to.deep.equal([["Priya", "unknown"], ["Mr Whitfield", "opponent"]]);
      expect(parsed.incidentTown?.sources[0]?.messageId).to.equal("msg-1");
      expect(extract("York").incidentTown).to.equal(null);
      expect(parsed.reasonGiven).to.deep.equal([]);
    });

    it("keeps a cited district and city as a single place", () => {
      const account = [{ ...messages[0]!, text: "I live in Busan. I worked in Seo-gu, Incheon." }];
      const place = (town: string) => parseIntakeReply(reply({ summary: "Unpaid wages", incidentTown: [{ text: town, sentence: 2, sources: ["M1"] }] }), [], account)!.incidentTown?.text;
      expect(place("Seo-gu, Incheon")).to.equal("Seo-gu, Incheon");
      expect(place("Seo-gu, Busan")).to.be.undefined;
    });

    it("validates a single sourced place even when the reader unwraps its array", () => {
      const text = "Nakatira ako ngayon sa Pasig. Sa Barangay 123 ang inuupahan kong unit.";
      const account = [{ ...messages[0]!, text }];
      const place = (town: string) => parseIntakeReply(reply({ summary: "Isang unit", incidentTown: { text: town, sources: ["M1"] } }), [], account)!.incidentTown?.text;
      expect(place("Barangay 123")).to.equal("Barangay 123");
      expect(place("Pasig")).to.be.undefined;
      expect(place("Cebu City")).to.be.undefined;
    });

    it("recognises Korean introductions with a role, while keeping a separately named landlord", () => {
      for (const introduction of ["저는 세입자 한서윤입니다.", "저는 한서윤이라고 합니다.", "한서윤이라고 해요."]) {
        const account = [{ ...messages[0]!, text: `${introduction} 집주인 문해솔은 “저는 문해솔입니다”라고 답했어요.` }];
        const people = ["한서윤", "문해솔"].map((name) => ({ name, kind: "opponent", sources: ["M1"] }));
        const parsed = parseIntakeReply(reply({ people }), [], account)!;
        expect(deriveFormFields({ ...parsed, typeOfAction: [], venue: null }).opponents?.map(p => p.name), introduction).to.deep.equal(["문해솔"]);
      }
    });

    it("uses the Korean incident address even when a home town is volunteered in the same sentence", () => {
      for (const home of ["지금은 대전에 살아요.", "현재 거주지는 대전이지만", "대전에 살고 있지만"]) {
        const account = [{ ...messages[0]!, text: `${home} 부산 수영구의 집에서 보증금 문제가 생겼어요.` }];
        const place = (town: string) => parseIntakeReply(reply({ summary: "보증금 문제", incidentTown: [{ text: town, sources: ["M1"] }] }), [], account)!.incidentTown?.text;
        expect(place("대전"), home).to.be.undefined;
        expect(place("부산 수영구")).to.equal("부산 수영구");
      }
    });

    it("accepts a connected Korean copula in a workplace address", () => {
      const account = [{ ...messages[0]!, text: "거주지는 전주시이고 근무지는 충청북도 청주시이고 임금 문제는 직장에서 생겼어요." }];
      const place = (text: string) => parseIntakeReply(reply({ summary: "임금 문제", incidentTown: [{ text, sources: ["M1"] }] }), [], account)!.incidentTown;
      expect(place("충청북도 청주시")?.text).to.equal("충청북도 청주시");
      expect(place("전주시")).to.equal(null);
    });

    it("grounds a location in the cited original sentence across Korean grammatical changes", () => {
      const account = [{ ...messages[0]!, text: "저는 대전에 살아요. 동생이 인천에 있는 가게에서 일했는데 급여를 못 받았어요." }];
      const place = (town: string, sentence: number) => parseIntakeReply(reply({ summary: "임금 문제", incidentTown: [{
        text: town, sentence, evidence: "동생 가람이 인천에 있는 가게에서 일했어요.", sources: ["M1"],
      }] }), [], account)!.incidentTown?.text;
      expect(place("인천", 2)).to.equal("인천");
      expect(place("인천", 1)).to.be.undefined;
      expect(place("대전", 1)).to.be.undefined;
      expect(place("대전", 20)).to.be.undefined;
    });

    it("keeps the unpaid outcome when a quoted offer stops at a contrast", () => {
      const offer = "회사에서 30만 원을 주겠다고 했지만";
      const full = `${offer} 아직 받지 못했어요.`;
      const account = [{ ...messages[0]!, text: `${full} 다음 날 퇴사했어요.` }];
      const read = (text: string) => parseIntakeReply(reply({ accountDetails: [{ kind: "offer", text, sources: ["M1"] }] }), [], account);
      expect(read(offer)?.currentStatus.map(item => item.text)).to.deep.equal([full]);
      expect(read("회사에서 35만 원을 주겠다고 했지만")).to.be.null;
    });

    it("separates an actual partial refund from an offer of a further refund", () => {
      const paid = "70만 원을 받았어요.";
      const offer = "20만 원을 더 주겠대요.";
      const account = [{ ...messages[0]!, text: `${paid} ${offer}` }];
      const parsed = parseIntakeReply(reply({ accountDetails: [
        { kind: "actualPayment", text: paid, sources: ["M1"] },
        { kind: "offer", text: offer, sources: ["M1"] },
      ] }), [], account)!;
      const fields = deriveFormFields({ ...parsed, typeOfAction: [], venue: null });
      expect(fields.roleAndTerms.map(s => s.text)).to.deep.equal([paid]);
      expect(fields.currentStatus?.map(s => s.text)).to.deep.equal([offer]);
    });

    it("accepts a town quoted by the client and leaves competing, partial or assistant-only place names unresolved", () => {
      const account = [{ ...messages[0]!, text: "I live in Derbyshire. The collision happened in Stirling." },
        { ...messages[0]!, id: "assistant", role: "ai" as const, text: "Was it in Derby?" }];
      const town = (text: string, source: string) => ({ text, sources: [source], ukJurisdiction: "Scotland" });
      const extract = (candidates: ReturnType<typeof town>[]) => parseIntakeReply(reply({ summary: "The client reported a collision.", incidentTown: candidates }), [], account)?.incidentTown;
      expect(extract([town("Stirling", "M1")])).to.include({ text: "Stirling", ukJurisdiction: "Scotland" });
      expect(extract([town("Derby", "M1")])).to.equal(null);
      expect(extract([town("Derby", "M2")])).to.equal(null);
      expect(extract([town("Stirling", "M1"), town("Derbyshire", "M1")])).to.equal(null);
    });

    it("presents corrected roles and amounts after a stale extraction, retaining both sources of a disagreement", () => {
      const raw = parseIntakeReply(reply({
        people: [{ name: "Priya", role: "opposing party", kind: "opponent", sources: ["D1"] }, { name: "Mr Whitfield", role: "landlord", kind: "opponent", sources: ["M1"] }],
        roleAndTerms: [{ text: "Mr Whitfield kept £1,120 of my £1,450 deposit", sources: ["M1"] }, { text: "£1,120 on the receipt", sources: ["D1"] }],
        missing: [{ question: "What period did the £1,120 cover?", why: "Clarify the £1,120 amount." }],
      }), docs, [{ ...messages[0]!, text: "My landlord Mr Whitfield kept £1,120 of my £1,450 deposit." }])!;
      const intake: CaseIntake = { ...raw, generatedAt: null, status: "STALE", updates: { allowed: true, leftToday: 1 }, completeness: null, formFields: deriveFormFields({ ...raw, typeOfAction: [], venue: null }) };
      const turn: QuestionTurn = { id: "place", question: "Where?", why: "", answer: "I'm Priya. He kept £1,020.", skipped: false, value: null, messageId: "correction-1",
        edits: [{ detail: "otherSide", value: "Mr Whitfield", people: [{ name: "Priya", kind: "client" }] }, { detail: "terms", value: "£1,020 withheld from a £1,450 deposit", replace: { before: "£1,120", after: "£1,020" } }] };
      applyFactEdits(intake, [turn]);
      const repeated = structuredClone(intake);
      expect(applyFactEdits(intake, [turn])).to.deep.equal(repeated);
      expect(intake.formFields.opponents?.map((p) => p.name)).to.deep.equal(["Mr Whitfield"]);
      expect(intake.people.map((p) => p.name)).to.deep.equal(["Priya", "Mr Whitfield"]);
      expect(intake.conflicts[0]?.sources.map((s) => s.kind)).to.deep.equal(["DOCUMENT", "CLIENT"]);
      expect(intake.missing[0]).to.include({ question: "What period did the £1,020 cover?", why: "Clarify the £1,020 amount." });
      expect(intake.formFields.roleAndTerms.map((i) => [i.text, i.sources[0]?.messageId])).to.deep.equal([["£1,120 on the receipt", null], ["£1,020 withheld from a £1,450 deposit", "correction-1"]]);
    });

    it("shows one current party when a client corrects the surname in the stored full name", () => {
      const story = "Mr Whitfield and River Ltd kept £350.";
      const correction = "His surname is Whitford, not Whitfield. The amount was £385.";
      const raw = parseIntakeReply(reply({
        people: [{ name: "Mr Whitfield", kind: "opponent", sources: ["M1", "D1"] },
          { name: "River Ltd", kind: "opponent", sources: ["M1"] }],
        facts: [{ text: story, sources: ["M1"] }],
      }), docs, [{ ...messages[0]!, text: story }])!;
      const file: CaseIntake = { ...raw, generatedAt: null, status: "STALE", updates: { allowed: true, leftToday: 1 }, completeness: null,
        formFields: deriveFormFields({ ...raw, typeOfAction: [], venue: null }) };
      const turn: QuestionTurn = { id: "turn", messageId: "correction", question: "", why: "", skipped: false, answer: correction, edits: [
        { detail: "otherSide", value: "Mr Whitford", people: [{ name: "Mr Whitford", kind: "opponent" }], evidence: correction, replace: { before: "Whitfield", after: "Whitford" } },
        { detail: "terms", value: "£385 kept", evidence: correction, replace: { before: "£350", after: "£385" } },
      ] };
      applyFactEdits(file, [turn]);
      expect(file.formFields.parties.map(p => p.name)).to.deep.equal(["River Ltd", "Mr Whitford"]);
      expect(file.formFields.opponents?.map(p => p.name)).to.deep.equal(["River Ltd", "Mr Whitford"]);
      expect(file.facts[0]?.text).to.equal("Mr Whitford and River Ltd kept £385.");
      expect(file.conflicts.map(c => [c.description, c.sources.map(s => s.kind)])).to.deep.equal([
        ["Mr Whitfield (document). Mr Whitford (client).", ["DOCUMENT", "CLIENT"]],
      ]);
      const once = structuredClone(file);
      expect(applyFactEdits(file, [turn])).to.deep.equal(once);
    });

    it("keeps the rest of a participant's name when the client supplies only its corrected surname", () => {
      const story = "Alex Field and Jo Fielding kept the payment.";
      const correction = "The surname is Ford, not Field.";
      const raw = parseIntakeReply(reply({ people: ["Alex Field", "Jo Fielding"].map(name => ({ name, kind: "opponent", sources: ["M1"] })),
        facts: [{ text: story, sources: ["M1"] }] }), docs, [{ ...messages[0]!, text: story }])!;
      const file: CaseIntake = { ...raw, generatedAt: null, status: "STALE", updates: { allowed: true, leftToday: 1 }, completeness: null,
        formFields: deriveFormFields({ ...raw, typeOfAction: [], venue: null }) };
      const turn: QuestionTurn = { id: "turn", messageId: "correction", question: "", why: "", skipped: false, answer: correction, edits: [
        { detail: "otherSide", value: "Ford", people: [{ name: "Ford", kind: "opponent" }], evidence: correction, replace: { before: "Field", after: "Ford" } },
      ] };
      applyFactEdits(file, [turn]);
      expect(file.formFields.parties.map(p => p.name)).to.deep.equal(["Jo Fielding", "Alex Ford"]);
      expect(file.facts[0]?.text).to.equal("Alex Ford and Jo Fielding kept the payment.");
      const once = structuredClone(file);
      expect(applyFactEdits(file, [turn])).to.deep.equal(once);
    });

    it("merges items with identical text into one, keeping every cited source", () => {
      const parsed = parseIntakeReply(
        reply({
          timeline: [
            { text: "Dismissal", date: "2026-03-03", datePrecision: "DAY", sources: ["M1"] },
            { text: "Dismissal", date: "2026-03-03", datePrecision: "DAY", sources: ["D2 p.1"] },
          ],
        }),
        docs,
        messages,
      );
      expect(parsed!.timeline).to.have.length(1);
      expect(parsed!.timeline[0]!.sources).to.have.length(2);
    });

    it("resolves a document handle with a page, and a message handle, to their real ids", () => {
      const parsed = parseIntakeReply(
        reply({
          summary: "The client describes a dismissal.",
          facts: [{ text: "Dismissed on 3 March 2026.", sources: ["M1"] }],
          timeline: [{ text: "Dismissal", date: "2026-03-03", datePrecision: "DAY", sources: ["D2 p.1"] }],
        }),
        docs,
        messages,
      );
      expect(parsed).to.not.be.null;
      expect(parsed!.facts[0]!.sources).to.deep.equal([{ kind: "CLIENT", messageId: "msg-1", documentId: null, documentName: null, page: null }]);
      expect(parsed!.timeline[0]!.sources).to.deep.equal([{ kind: "DOCUMENT", messageId: null, documentId: "doc-2", documentName: "Dismissal letter.pdf", page: 1,
        extractionRevision: "v1", chunkIds: ["letter-1"], quote: "Dismissal on 3 March 2026." }]);
    });

    it("drops a source that cites a handle outside this run's documents or messages", () => {
      // Both sources are unresolvable, so the fact is dropped — and with nothing else in the
      // reply, there's nothing usable left at all.
      const parsed = parseIntakeReply(reply({ facts: [{ text: "Something", sources: ["M99", "D9"] }] }), docs, messages);
      expect(parsed).to.be.null;

      // Alongside something else that does resolve, only the unresolvable fact is dropped.
      const withSummary = parseIntakeReply(reply({ summary: "ok", facts: [{ text: "Something", sources: ["M99", "D9"] }] }), docs, messages);
      expect(withSummary!.facts).to.have.length(0);
      expect(withSummary!.summary).to.equal("ok");
    });

    it("drops an item with no sources at all", () => {
      const parsed = parseIntakeReply(reply({ summary: "ok", goals: [{ text: "Get compensation", sources: [] }] }), docs, messages);
      expect(parsed!.goals).to.have.length(0);
    });

    it("keeps missing-information items with no sources, since none are ever sourced", () => {
      const parsed = parseIntakeReply(reply({ missing: [{ question: "What date was the written warning?", why: "Not mentioned yet" }] }), docs, messages);
      expect(parsed!.missing).to.have.length(1);
      expect(parsed!.missing[0]).to.deep.include({ question: "What date was the written warning?", why: "Not mentioned yet" });
    });

    it("requires at least two surviving sources for a conflict, dropping one left with only one", () => {
      const parsed = parseIntakeReply(
        reply({
          conflicts: [
            { description: "Two dates for the same dismissal", sources: ["M1", "D1 p.2"] },
            { description: "Single-sourced, not really a conflict", sources: ["M1", "M99"] },
          ],
        }),
        docs,
        messages,
      );
      expect(parsed!.conflicts).to.have.length(1);
      expect(parsed!.conflicts[0]!.sources).to.have.length(2);
    });

    it("drops a date that isn't a real calendar date, keeping the item with no date", () => {
      const parsed = parseIntakeReply(reply({ timeline: [{ text: "Some event", date: "not-a-date", sources: ["M1"] }] }), docs, messages);
      expect(parsed!.timeline[0]!.date).to.be.null;
      expect(parsed!.timeline[0]!.datePrecision).to.equal("UNKNOWN");
    });

    it("gives the same item the same id across two separate runs with the same text", () => {
      const first = parseIntakeReply(reply({ goals: [{ text: "Get my job back", sources: ["M1"] }] }), docs, messages);
      const second = parseIntakeReply(reply({ goals: [{ text: "Get my job back", sources: ["M3"] }] }), docs, messages);
      expect(first!.goals[0]!.id).to.equal(second!.goals[0]!.id);
    });

    it("returns null for a reply with no JSON object", () => {
      expect(parseIntakeReply("Sorry, I can't help with that.", docs, messages)).to.be.null;
    });

    it("returns null for a reply with nothing usable: no summary and every list empty", () => {
      expect(parseIntakeReply(reply({ summary: "", facts: [], goals: [] }), docs, messages)).to.be.null;
    });

    it("de-duplicates repeated sources on one item", () => {
      const parsed = parseIntakeReply(reply({ facts: [{ text: "Dismissed", sources: ["M1", "M1", "m1"] }] }), docs, messages);
      expect(parsed!.facts[0]!.sources).to.have.length(1);
    });
  });

  describe("caseDetailsPeople", () => {
    it("maps each case party to a name and role, in order", () => {
      expect(caseDetailsPeople([{ name: "Acme Ltd", designation: "Opposing party" }])).to.deep.equal([{ name: "Acme Ltd", role: "Opposing party" }]);
    });
  });

  describe("caseDetailsBlock", () => {
    // Shared with IntakeChatSvc's chat-wonder grounding (intake-chat.service.ts): the same text
    // tells intake not to re-ask what the client already answered on the case form.
    const details = { title: "Dismissal", caseAreas: ["Employment"], ukJurisdiction: "England and Wales", where: "Leeds", side: "CLAIMANT" as const, notes: "Wants compensation." };

    it("states every answered field, never asking the reader to repeat them", () => {
      const block = caseDetailsBlock(details, [{ name: "Acme Ltd", designation: "Opposing party" }]);
      expect(block).to.include("already confirmed by the client, do not repeat them");
      expect(block).to.include("Title: Dismissal");
      expect(block).to.include("Type of problem: Employment");
      expect(block).to.include("Part of the UK: England and Wales");
      expect(block).to.include("Town or city: Leeds");
      expect(block).to.include("The client is: bringing the complaint");
      expect(block).to.include("The client's note: Wants compensation.");
      expect(block).to.include("Acme Ltd (Opposing party)");
    });

    it("says plainly when a field was never set, rather than leaving it blank", () => {
      const block = caseDetailsBlock({ title: "Dismissal", caseAreas: [], ukJurisdiction: null, where: null, side: null, notes: null }, []);
      const outside = caseDetailsBlock({ title: "Dismissal", caseAreas: [], ukJurisdiction: null, outsideUk: true, where: null, side: null, notes: null }, []);
      // Not known yet and outside the UK read differently to the AI (#973).
      expect(outside).to.include("Part of the UK: outside the UK (the client said so)");
      expect(block).to.include("Type of problem: not set");
      expect(block).to.include("Part of the UK: not set");
      expect(block).to.include("Town or city: not set");
      expect(block).to.include("The client is: not set");
      expect(block).to.include("The client's note: none");
      expect(block).to.include("People already named on the case form");
      expect(block).to.include(": none");
    });

    it("reads RESPONDENT as responding to the complaint", () => {
      expect(caseDetailsBlock({ ...details, side: "RESPONDENT" }, [])).to.include("The client is: responding to one");
    });

    it("leaves out the part of the UK on another site's case, keeping the town", () => {
      // A KR case never has one: "not set" would read to the intake as a question still to ask.
      const block = caseDetailsBlock({ ...details, ukJurisdiction: null, where: "서울 강남구" }, [], false);
      expect(block).to.not.include("Part of the UK");
      expect(block).to.include("Type of problem: Employment\nTown or city: 서울 강남구");
    });
  });

  describe("readinessBlock", () => {
    // Regression for a live bug (2026-11-03): the chat model kept re-asking things the
    // conversation had already answered (a goal stated inline, "nothing's been signed yet"
    // restated as an emphatic answer) because it had to re-derive "already answered" purely by
    // re-reading raw chat text itself, every turn — unreliable in a long conversation. Jev's own
    // independent readiness check (lawyer-readiness-jev.ts) already computes this correctly, every
    // turn, for the client's own checklist UI — this feeds that same verdict back into the model's
    // own context as ground truth, instead of asking it to re-derive what Jev already knows.
    const criteria = [
      { key: "problem", label: "What kind of problem it is", met: true, confidence: 0.9 },
      { key: "place", label: "Where in the UK it happened", met: true, confidence: 0.85 },
      { key: "otherSide", label: "Who the other side is", met: false, confidence: 0.2 },
      { key: "events", label: "What happened, and roughly when", met: false, confidence: 0.1 },
      { key: "goal", label: "What you want to get out of it", met: true, confidence: 0.95 },
      { key: "status", label: "What's happened since, and where things stand now", met: true, confidence: 0.8 },
    ] as const;

    it("lists met criteria as confirmed and unmet criteria as still to pursue", () => {
      const block = readinessBlock([...criteria]);
      expect(block).to.include("Already confirmed");
      expect(block).to.include("do not ask about");
      expect(block).to.include("What kind of problem it is");
      expect(block).to.include("Where in the UK it happened");
      expect(block).to.include("What you want to get out of it");
      expect(block).to.include("What's happened since, and where things stand now");
      expect(block).to.include("Still open");
      expect(block).to.include("respect a pause");
      expect(block).to.include("Only claim readiness after the readiness check passes");
      expect(block).to.include("Who the other side is");
      expect(block).to.include("What happened, and roughly when");
    });

    it("lists every criterion as still open when nothing is confirmed yet", () => {
      const block = readinessBlock(criteria.map((c) => ({ ...c, met: false })));
      expect(block).to.include("Still open");
      expect(block).to.not.include("Already confirmed");
      for (const c of criteria) expect(block).to.include(c.label);
    });

    it("is empty for an empty criteria list (Jev disabled, or not checked yet)", () => {
      expect(readinessBlock([])).to.equal("");
    });
  });

  describe("buildIntakePrompt", () => {
    it("tells the model it is not giving legal advice, and includes the conversation and document handles", () => {
      const prompt = buildIntakePrompt({
        caseDetails: { title: "Dismissal", caseAreas: ["Employment"], ukJurisdiction: "England and Wales", where: "Leeds", side: "CLAIMANT", notes: null },
        parties: [],
        messages,
        documents: docs,
        documentExcerpts: "",
        today: "2026-03-10",
      });
      expect(prompt).to.include("not giving legal advice");
      expect(prompt).to.include("M1 (2026-03-04, client): I was dismissed on 3 March 2026.");
      expect(prompt).to.include("Sentence starts in M1: [1] I was dismissed");
      expect(prompt).to.include("D1: Employment contract.pdf");
    });

    it("keeps display text in the client's language and classifies witnesses by kind", () => {
      const prompt = buildIntakePrompt({
        caseDetails: { title: "Dismissal", caseAreas: ["Employment"], ukJurisdiction: "England and Wales", where: "Leeds", side: "CLAIMANT", notes: null },
        parties: [],
        messages,
        documents: docs,
        documentExcerpts: "",
        today: "2026-03-10",
      });
      expect(prompt).to.include('set kind to "witness"');
      expect(prompt).to.include("in English, whatever language the client or the documents use, and never mix languages between fields.");
      expect(prompt).not.to.include("plain English");
    });

    it("writes everything in the app language, even on a Korean case with a Korean first message", () => {
      const input = {
        tenantCode: "KR",
        caseDetails: { title: "해고", caseAreas: ["Employment"], ukJurisdiction: null, where: "성남", side: "CLAIMANT", notes: null },
        parties: [],
        messages: [{ ...messages[0]!, text: "회사에서 갑자기 해고됐어요. 임금도 못 받았어요. 한빛물류 주식회사입니다." }],
        documents: docs,
        documentExcerpts: "",
        today: "2026-03-10",
        suggestFrom: [{ code: "EMP", name: "Employment" }],
      };
      const english = buildIntakePrompt({ ...input, language: "en" });
      expect(english).to.include("in English, whatever language the client or the documents use");
      expect(english).to.include("a short, neutral title for this case in English");
      expect(english).not.to.include("in Korean");
      expect(english).not.to.include("client's own language");
      expect(buildIntakePrompt(input)).to.include("in Korean, whatever language");
      expect(buildIntakePrompt({ ...input, language: "ko" })).to.include("title for this case in Korean");
    });
  });

  describe("deriveFormFields (#157)", () => {
    const person = (role: string) => ({ id: "p1", name: "Jo", role, text: role, sources: [] });

    it("splits people into parties and witnesses by role, and lists nothing missing when every group has something", () => {
      const result = deriveFormFields({
        people: [{ ...person("the employer"), kind: "opponent" }, person("a witness to the dismissal")],
        timeline: [{ id: "e1", text: "Dismissed", sources: [], date: "2026-03-03", datePrecision: "DAY" }],
        goals: [{ id: "g1", text: "Get my job back", sources: [] }],
        relationship: [{ id: "r1", text: "Employee of Acme Logistics since 2021", sources: [] }],
        roleAndTerms: [{ id: "t1", text: "Warehouse supervisor, £32,000/year", sources: [] }],
        reasonGiven: [{ id: "g2", text: "Employer said role was redundant", sources: [] }],
        typeOfAction: ["Employment"],
        venue: "England and Wales",
      });
      expect(result.parties).to.have.length(1);
      expect(result.witnesses).to.have.length(1);
      expect(result.witnesses[0]!.role).to.equal("a witness to the dismissal");
      expect(result.missing).to.deep.equal([]);
    });

    it("reports every empty group as missing, without guessing a value for it", () => {
      const result = deriveFormFields({ people: [], timeline: [], goals: [], relationship: [], roleAndTerms: [], reasonGiven: [], typeOfAction: [], venue: null });
      expect(result.missing).to.deep.equal([
        "parties", "witnesses", "typeOfAction", "venue", "timeline", "clientGoals", "relationship", "roleAndTerms", "reasonGiven",
      ]);
      expect(result.parties).to.deep.equal([]);
      expect(result.venue).to.equal(null);
    });

    it("generalises across non-employment case types just as well — a tenancy reads naturally into the same fields", () => {
      const result = deriveFormFields({
        people: [person("the landlord")],
        timeline: [],
        goals: [],
        relationship: [{ id: "r1", text: "Tenant of 12 Mill Street since 2023", sources: [] }],
        roleAndTerms: [{ id: "t1", text: "Assured shorthold tenancy, £950/month rent", sources: [] }],
        reasonGiven: [{ id: "g2", text: "Landlord cited rent arrears", sources: [] }],
        typeOfAction: ["Housing"],
        venue: "England and Wales",
      });
      expect(result.relationship[0]!.text).to.equal("Tenant of 12 Mill Street since 2023");
      expect(result.missing).to.not.include("relationship");
      expect(result.missing).to.not.include("roleAndTerms");
      expect(result.missing).to.not.include("reasonGiven");
    });
  });
});

describe("one output language per intake file (#884)", () => {
  it("accepts English with a Korean name or quotation, and refuses a mainly Korean line", () => {
    expect(fitsOutputLanguage("Dismissed by 한빛물류 without notice", "en")).to.equal(true);
    expect(fitsOutputLanguage('The manager said "내일부터 나오지 마세요"', "en")).to.equal(true);
    expect(fitsOutputLanguage("공지 없이 해고됨", "en")).to.equal(false);
    expect(fitsOutputLanguage("Wala akong natanggap na sahod", "tl")).to.equal(true);
  });

  it("requires Korean in a Korean file", () => {
    expect(fitsOutputLanguage("공지 없이 해고됨", "ko")).to.equal(true);
    expect(fitsOutputLanguage("Dismissed without notice", "ko")).to.equal(false);
  });

  it("never lets a wrong-language title or line through, and keeps the rest", () => {
    const item = (text: string) => ({ id: text, text, sources: [] });
    const parsed = {
      summary: "The client was dismissed without notice.",
      suggestedTitle: "부당 해고와 미지급 임금",
      suggestedAreas: [],
      storySoFar: [{ id: "a", kind: "FACT", text: "You were dismissed.", sources: [] }, { id: "b", kind: "FACT", text: "회사가 해고를 통보했어요.", sources: [] }],
      timeline: [{ ...item("공지 없이 해고됨"), date: null, datePrecision: "UNKNOWN" }, { ...item("Paid late in March"), date: null, datePrecision: "UNKNOWN" }],
      facts: [item("Pay was due within 14 days")],
      goals: [], concerns: [item("미지급 임금")], people: [], questionsForLawyer: [], deadlines: [], missing: [], conflicts: [],
      relationship: [], roleAndTerms: [], reasonGiven: [], currentStatus: [],
    } as unknown as NonNullable<ReturnType<typeof parseReplyForLanguage>>;
    const { parsed: clean, dropped } = withoutMisfitLanguage(parsed, "en");
    expect(dropped).to.equal(4);
    expect(clean.suggestedTitle).to.equal(null);
    expect(clean.summary).to.equal("The client was dismissed without notice.");
    expect(clean.storySoFar.map((l) => l.text)).to.deep.equal(["You were dismissed."]);
    expect(clean.timeline.map((e) => e.text)).to.deep.equal(["Paid late in March"]);
    expect(clean.facts).to.have.length(1);
    expect(clean.concerns).to.have.length(0);
  });
});

describe("the same entity written two ways", () => {
  const chat = { kind: "CLIENT", messageId: "m1", documentId: null, documentName: null, page: null } as const;
  const contract = { kind: "DOCUMENT", messageId: null, documentId: "d1", documentName: "contract.pdf", page: 1 } as const;
  const org = (name: string, role: string, source: typeof chat | typeof contract, kind: "opponent" | "client" | "witness" | "unknown" = "opponent") =>
    ({ id: name, text: role, name, role, kind, sources: [source] });

  it("normalises legal forms in English and Korean", () => {
    for (const name of ["Hanbit Logistics Co., Ltd.", "Hanbit Logistics Ltd", "HANBIT LOGISTICS INC.", "Hanbit Logistics Limited", "주식회사 Hanbit Logistics", "(주)Hanbit Logistics", "㈜ Hanbit Logistics"]) {
      expect(normaliseEntityName(name), name).to.equal("hanbit logistics");
    }
    expect(normaliseEntityName("주식회사 한빛물류")).to.equal(normaliseEntityName("(주)한빛물류"));
    expect(normaliseEntityName("Limited")).to.equal("limited");
  });

  it("merges the chat and contract names into one entry with both sources and the fuller name", () => {
    const merged = mergeSameEntities([org("Hanbit Logistics", "employer", chat), org("Hanbit Logistics Co., Ltd.", "employer named in the employment contract", contract)]);
    expect(merged).to.have.length(1);
    expect(merged[0]!.name).to.equal("Hanbit Logistics Co., Ltd.");
    expect(merged[0]!.role).to.equal("employer named in the employment contract");
    expect(merged[0]!.sources).to.deep.equal([chat, contract]);
  });

  it("joins roles that don't contain each other", () => {
    expect(mergeSameEntities([org("Acme Ltd", "employer", chat), org("Acme", "landlord", contract)])[0]!.role).to.equal("employer; landlord");
  });

  it("keeps a branch, and a company's CEO, as separate entities", () => {
    const merged = mergeSameEntities([org("Hanbit Logistics", "employer", chat), org("Hanbit Logistics Busan Branch", "workplace", chat), org("Han Tae-sik", "CEO", chat, "other" as never)]);
    expect(merged).to.have.length(3);
  });

  it("never merges a client with an opponent of the same name", () => {
    expect(mergeSameEntities([org("Kim", "me", chat, "client"), org("Kim", "other side", chat, "opponent")])).to.have.length(2);
  });

  it("does not change what it was given", () => {
    const a = org("Acme", "employer", chat);
    mergeSameEntities([a, org("Acme Ltd", "employer", contract)]);
    expect(a.name).to.equal("Acme");
    expect(a.sources).to.have.length(1);
  });

  it("lists the employer once in the case draft's parties and opponents", () => {
    const fields = deriveFormFields({
      people: [org("Hanbit Logistics", "employer", chat), org("Hanbit Logistics Co., Ltd.", "employer named in the employment contract", contract)],
      timeline: [], goals: [], relationship: [], roleAndTerms: [], reasonGiven: [], typeOfAction: [], venue: null,
    });
    expect(fields.parties).to.have.length(1);
    expect(fields.opponents).to.have.length(1);
  });

  it("matches a form-only party to its sourced entry written with a legal form", () => {
    const form = { id: "f", text: "employer", name: "Hanbit Logistics", role: "employer", kind: "opponent" as const, sources: [{ kind: "CASE_DETAILS", messageId: null, documentId: null, documentName: null, page: null } as const] };
    const merged = mergeCaseParticipants([form, org("Hanbit Logistics Co., Ltd.", "employer", contract)]);
    expect(merged).to.have.length(1);
    expect(merged[0]!.sources).to.have.length(2);
  });
});

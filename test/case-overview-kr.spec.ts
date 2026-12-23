/** What a KR case overview says about people, dates, facts and documents (#921). The AI is stubbed. */
import { expect } from "chai";
import { afterEach, describe, it } from "mocha";
import DocumentChunkRepo from "../src/repositories/document-chunk.repository";
import type { CaseIntake, IntakePerson } from "../src/types/client-intake";
import { buildFactExcerptPack, mentionsFact } from "../src/utils/case-document-excerpts";
import { buildIntakePrompt, parseIntakeReply, withoutMisfitLanguage } from "../src/utils/client-intake-extract";
import { intakeDocumentContext, intakeReaderEvidence } from "../src/services/intake-document-context";
import { applyFactEdits } from "../src/utils/client-question-turn";
import { reviewDocumentClaims } from "../src/services/intake-claim-review";
import { withoutKnownYears } from "../src/utils/intake-known-dates";
import { shownIntake, withoutUnnamedTwins } from "../src/utils/intake-people";

const source = (messageId: string) => ({ kind: "CLIENT" as const, messageId, documentId: null, documentName: null, page: null });
const person = (name: string, role: string, kind?: IntakePerson["kind"], from = name): IntakePerson =>
  ({ id: name, name, role, text: role, ...(kind && { kind }), sources: [source(from)] });
const names = (...people: IntakePerson[]) => withoutUnnamedTwins(people).map(p => p.name);

describe("KR case overview (#921)", () => {
  const { findIdsByDocument, findTextsByIds } = DocumentChunkRepo;
  afterEach(() => { Object.assign(DocumentChunkRepo, { findIdsByDocument, findTextsByIds }); });

  describe("people", () => {
    it("lists someone known by name and by role once, with every source", () => {
      const [kang, ...rest] = withoutUnnamedTwins([person("landlord", "landlord", "opponent", "chat"), person("Kang Man-ho", "Landlord named in the lease", "opponent", "lease")]);
      expect(rest).to.be.empty;
      expect([kang!.name, kang!.sources.map(s => s.messageId)]).to.deep.equal(["Kang Man-ho", ["lease", "chat"]]);
      expect(names(person("집주인", "집주인"), person("강만호", "집주인", "opponent"))).to.deep.equal(["강만호"]);
      expect(names(person("The CEO", "CEO", "other"), person("Park", "CEO of Hanbit", "other"))).to.deep.equal(["Park"]);
    });

    it("keeps the role when it could be someone else, or nobody is named", () => {
      const kang = person("Kang Man-ho", "landlord", "opponent"), landlord = person("landlord", "landlord", "opponent");
      expect(names(landlord)).to.deep.equal(["landlord"]);
      expect(names(landlord, kang, person("Choi", "landlord", "opponent"))).to.have.length(3);
      expect(names(landlord, person("Choi", "landlord's agent", "opponent"))).to.have.length(2);
      expect(names(landlord, person("Choi", "former landlord", "opponent"))).to.have.length(2);
      expect(names(person("witness", "witness", "witness"), person("Choi", "witness", "witness"))).to.have.length(2);
      expect(names(landlord, person("Choi", "landlord", "witness"))).to.have.length(2);
      const apart: [IntakePerson, IntakePerson][] = [
        [person("former landlord", "landlord"), kang], [person("landlord", "landlord"), person("Choi", "landlord of the previous flat")],
        [person("other tenant", "tenant"), person("Lee Su-jin", "tenant", "client")], [person("tenant", "tenant"), person("Lee Su-jin", "tenant", "client")],
        [person("a colleague", "colleague"), person("Park", "colleague")], [person("동료", "동료"), person("박지민", "동료")],
        [person("CEO", "CEO of Hanbit"), person("Park", "CEO of Daehan")], [person("manager", "manager"), person("Choi", "manager at my old company")],
        [person("employer", "employer"), person("Daehan", "employer of the client's husband")], [person("owner", "owner"), person("Kim", "owner of the cafe next door")],
        [landlord, person("Choi", "lawyer (landlord)")], [landlord, person("Choi", "landlord (until 2024)")], [person("집주인", "집주인"), person("최민수", "집주인 (전)")],
        [person("Hanbit", "Hanbit"), person("Kim", "manager at Hanbit")], [person("이전 집주인", "집주인"), person("강만호", "집주인")],
      ];
      for (const pair of apart) expect(names(...pair), pair[0].name).to.have.length(2);
      expect(names(person("tenant", "tenant", "client"), person("Lee Su-jin", "client", "client"))).to.deep.equal(["Lee Su-jin"]);
      expect(names(landlord, person("The landlord", "landlord", "opponent"))).to.deep.equal(["landlord"]);
      // The one who is the other side stays the other side.
      expect(withoutUnnamedTwins([person("landlord", "landlord", "opponent"), person("Kang", "landlord", "unknown")]).map(p => [p.name, p.kind])).to.deep.equal([["Kang", "opponent"]]);
      // Two people entered on the form can share a name, and with it an id.
      expect(withoutUnnamedTwins([person("Kim", "Opposing party"), person("Kim", "Other")]).map(p => p.role)).to.deep.equal(["Opposing party", "Other"]);
      expect(names(kang, person("Lee Su-jin", "tenant", "client"))).to.deep.equal(["Kang Man-ho", "Lee Su-jin"]);
    });

    it("shows a role nobody is named for once, and facts in their case wording", () => {
      const fact = { id: "f", text: "I sent a demand letter.", display: "The client sent a demand letter.", sources: [source("m")] };
      const people = [person("landlord", "Landlord"), person("Hanbit", "Hanbit")];
      const intake = { storyLanguage: "en", people, facts: [fact], formFields: { parties: people, witnesses: [] } } as unknown as CaseIntake;
      const shown = shownIntake(intake);
      for (const list of [shown.people, shown.formFields.parties]) expect(list.map(p => p.role)).to.deep.equal(["name not given", "Hanbit"]);
      expect(shown.facts[0]!.text).to.equal("The client sent a demand letter.");
      expect([intake.facts[0]!.text, intake.people[0]!.role]).to.deep.equal([fact.text, "Landlord"]);
    });
  });

  describe("Still needed", () => {
    const dated = ["2026-09-15", "2026-11-05", "2026-12-20"].map(date => ({ date, datePrecision: "DAY" }));
    const kept = (...questions: string[]) => withoutKnownYears(questions.map(question => ({ id: question, question, why: "" })), dated).map(m => m.question);

    it("doesn't ask the year of dates the file has in full", () => {
      expect(kept("What year are 15 September, 5 Nov and December 20?", "9월 15일은 몇 년인가요?", "Anong taon ang ika-15 ng Setyembre?")).to.be.empty;
    });

    it("still asks what the file doesn't have", () => {
      const open = ["What year did you sign the lease that ends on 20 December?", "Which year did you move in? You gave notice on 15 September.",
        "What year was 15 September, and did the landlord reply?", "Can you confirm the year your lease began, before the 15 September message?",
        "Anong taon ka lumipat bago ang Setyembre 15?", "9월 15일 기준으로 몇 년 근무하셨나요?", "9월 15일에 계약한 지 몇 년 되었나요?", "What year was 3 May?", "What year are 15 September and 3 May?", "What year did you sign the lease?", "Which year was 15 September, and who was there?",
        "Was 15 September in 2025 or another year?", "When did you tell the landlord on 15 September?", "9월 15일부터 몇 년 동안 살았나요?"];
      expect(kept(...open)).to.deep.equal(open);
      expect(withoutKnownYears([{ id: "q", question: "What year was 15 September?", why: "" }], [...dated, { date: "2025-09-15" }])).to.have.length(1);
      expect(withoutKnownYears([{ id: "q", question: "What year was 1 September?", why: "" }], [{ date: "2026-09-01", datePrecision: "MONTH" }])).to.have.length(1);
    });

    it("has the fact check drop a question the case already answers", async () => {
      const read = parseIntakeReply(JSON.stringify({ missing: [{ question: "When did you give notice?", why: "" }] }), [], [{ id: "m", role: "user", text: "I gave notice on 15 September.", at: new Date() }])!;
      let prompt = "";
      await reviewDocumentClaims(read, [], [{ id: "m", role: "user", text: "I gave notice on 15 September.", at: new Date() }], async p => { prompt = p; return '{"supported":[]}'; });
      expect(prompt).to.include("do not support a question those passages already answer");
      expect(read.missing).to.be.empty;
    });
  });

  describe("reading", () => {
    const message = { id: "m", role: "user" as const, text: "I sent a certified demand letter on the fifth of November.", at: new Date("2026-12-01") };
    it("asks for the client, dates they must meet and facts in case wording", () => {
      const prompt = buildIntakePrompt({ caseDetails: { title: "Deposit", caseAreas: [], ukJurisdiction: null, where: null, side: null, notes: null },
        parties: [], messages: [message], documents: [], documentExcerpts: "", today: "2026-12-01", tenantCode: "KR" });
      expect(prompt).to.include('Always include the client, with kind "client"').and.include("You must move into your new flat by **20 December 2026**")
        .and.include("Never ask what this reply already answers").and.include("For facts, relationship, goals");
    });

    it("keeps a fact's case wording beside the client's words, in the file's language only", () => {
      const facts = (display: string) => withoutMisfitLanguage(parseIntakeReply(JSON.stringify({ facts: [{ text: message.text, display, sources: ["M1"] }] }), [], [message])!, "en").parsed.facts[0]!;
      const display = "The client sent a certified demand letter on 5 November.";
      expect([facts(display).text, facts(display).display]).to.deep.equal([message.text, display]);
      expect(facts("의뢰인은 내용증명을 보냈다.").display).to.equal(undefined);
    });

    it("shows a file an earlier version saved without some lists", () => {
      expect(shownIntake({ summary: "Old" } as any).summary).to.equal("Old");
      expect(shownIntake({ people: [person("landlord", "landlord")], formFields: { venue: null } } as any).people[0]!.role).to.equal("name not given");
    });

    it("doesn't keep showing what the client took back or corrected", () => {
      const file = (text: string, display: string) => ({ people: [], timeline: [], storySoFar: [], goals: [], missing: [], conflicts: [],
        facts: [{ id: "f", text, display, sources: [{ kind: "CLIENT", messageId: "m1", quote: text }] }],
        formFields: { roleAndTerms: [], relationship: [], reasonGiven: [], currentStatus: [], clientGoals: [], timeline: [], typeOfAction: [], venue: null } }) as any;
      const turn = (edit: object) => [{ messageId: "m2", edits: [edit] }] as any;
      const order = new Map([["m1", 0], ["m2", 1]]);
      const told = (intake: any) => shownIntake(applyFactEdits(intake.file, intake.turn, order)).facts.map(f => f.text);
      expect(told({ file: file("The flat was damp. The landlord hit me.", "The flat was damp and the landlord hit the client."),
        turn: turn({ detail: "fact", value: "He never touched me.", previous: { messageId: "m1", quote: "The landlord hit me." } }) }))
        .to.deep.equal(["The flat was damp.", "He never touched me."]);
      const corrected = (display: string) => told({ file: file("보증금은 2천만 원이었다.", display),
        turn: turn({ detail: "terms", value: "보증금 3천만 원", replace: { before: "2천만 원", after: "3천만 원" }, previous: { messageId: "m1", quote: "보증금은 2천만 원이었다." } }) });
      expect(corrected("The deposit was 20,000,000원.")).to.deep.equal(["보증금은 3천만 원이었다."]);
      expect(corrected("의뢰인의 보증금은 2천만 원이었다.")).to.deep.equal(["의뢰인의 보증금은 3천만 원이었다."]);
    });

    it("shows the source's own words when the case wording isn't supported or can't be checked", async () => {
      const check = async (reply: string) => {
        const read = parseIntakeReply(JSON.stringify({ facts: [{ text: message.text, display: "The landlord sent the letter.", sources: ["M1"] }] }), [], [message])!;
        let prompt = "";
        await reviewDocumentClaims(read, [], [message], async p => { prompt = p; return reply; });
        expect(prompt).to.include('"claim":"The landlord sent the letter."');
        return read.facts[0]!;
      };
      expect((await check('{"supported":["display-1"]}')).display).to.equal("The landlord sent the letter.");
      for (const reply of ['{"supported":[]}', "not json"]) {
        const fact = await check(reply);
        expect([fact.text, fact.display]).to.deep.equal([message.text, undefined]);
      }
    });
  });

  describe("Korean documents", () => {
    const REGISTRY = ["등기사항전부증명서 열람일시 2026-12-01 10:00", "소유자 강만호", "근저당권설정 2024년 5월 3일 채권최고액 금 120,000,000원 근저당권자 주식회사 국민은행"];
    const pack = (pages: string[], fillTo?: number) => {
      const rows = pages.map((chunkText, i) => ({ id: `c${i}`, caseDocumentId: "reg", chunkText, chunkIndex: i, pageNumber: i + 1 }));
      Object.assign(DocumentChunkRepo, { findIdsByDocument: async () => rows.map(r => r.id), findTextsByIds: async () => rows });
      return buildFactExcerptPack([{ id: "reg", name: "registry.pdf" }], fillTo).then(p => p.passages.map(x => x.pageNumber));
    };

    it("count a Korean date or a won amount as a fact", () => {
      for (const text of ["2024년 5월 3일", "5월 3일 접수", "2024. 5. 3.", "금 120,000,000원", "보증금 2억 원", "1억 2,000만원", "금일억이천만원정", "₩500,000", "KRW 20,000", "500만원만 돌려받았다", "월세 80만원인 방"]) expect(mentionsFact(text), text).to.equal(true);
      for (const text of ["소유자 강만호", "직원 3명", "서울 강남구 일원", "회원 및 임원", "제2조 3항", "하지만 원고는 이를 부인하였다", "2023가합1234 원고 김철수", "제1 원칙에 따라", "불만 원인 조사", "피고 1, 2 원심 판결"]) expect(mentionsFact(text), text).to.equal(false);
    });

    it("get their mortgage page read, and the rest where there is room", async () => {
      expect(await pack(REGISTRY)).to.deep.equal([1, 3]);
      expect(await pack(REGISTRY, 48)).to.deep.equal([1, 2, 3]);
      expect(await pack(REGISTRY, 2)).to.deep.equal([1, 3]);
    });

    it("don't push a later document out of the Interview's room", async () => {
      const docs = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `doc-${String(i).padStart(2, "0")}`, name: `${i}.pdf` }));
      const text = (word: string) => `${word} `.repeat(200).slice(0, 790);
      const rows = (id: string) => ["2024년 5월 3일 " + text(id), ...["가", "나", "다"].map(x => text(id + x))].map((chunkText, i) =>
        ({ id: `${id}:${i}`, caseDocumentId: id, chunkText, chunkIndex: i, pageNumber: i + 1 }));
      Object.assign(DocumentChunkRepo, { findIdsByDocument: async (id: string) => rows(id).map(r => r.id), findTextsByIds: async (ids: string[]) => rows(ids[0]!.split(":")[0]!) });
      const chat = await intakeDocumentContext("case", docs(12), "chat");
      for (let i = 1; i <= 12; i++) expect(chat, `D${i}`).to.include(`[D${i} p.1]`);
      // One document has room for its other pages too.
      expect(await intakeDocumentContext("case", docs(1), "chat")).to.include("[D1 p.4]");
      expect((await buildFactExcerptPack(docs(40), 48)).passages).to.have.length(48);
      expect((await intakeReaderEvidence("case", docs(1).map(d => ({ ...d, extractionRevision: "v1" })))).context).to.include("doc-00다");
    });
  });
});

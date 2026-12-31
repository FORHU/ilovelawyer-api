/** Who is who and where a case is, on the client's case overview (#928). The AI is stubbed. */
import { expect } from "chai";
import { describe, it } from "mocha";
import type { IntakePerson } from "../src/types/client-intake";
import { answeredUkRegion, buildIntakePrompt, deriveFormFields, incidentTownInstruction, parseIncidentTown, parseIntakeReply, partiesOf, statedRegion, withoutNonParties, type IntakeMessageInput } from "../src/utils/client-intake-extract";
import { checkedPeople, withClient, withRoleWordsFolded, withoutUnnamedTwins } from "../src/utils/intake-people";
import { rewordingOf, withoutGuessedGender } from "../src/utils/intake-money";

const client = (messageId: string) => ({ kind: "CLIENT" as const, messageId, documentId: null, documentName: null, page: null });
const person = (name: string, role: string, kind?: IntakePerson["kind"], from = "m1"): IntakePerson =>
  ({ id: name, name, role, text: role, ...(kind && { kind }), sources: [client(from)] });
const said = (id: string, text: string, role: "user" | "ai" = "user"): IntakeMessageInput => ({ id, role, text, at: new Date("2026-12-23T10:00:00Z") });
const kinds = (people: IntakePerson[]) => people.map(p => [p.name, p.kind ?? "unknown"]);

describe("Case overview people, parties and region (#928)", () => {
  describe("UK damp and mould: the client, their son, the GP and the letting agent", () => {
    const story = said("m1", "My name is Euan MacLeod. Black mould is growing in my son's bedroom and the letting agent keeps blaming us. Callum's GP, Dr A. Fraser at Partick Medical Practice, wrote a letter.");
    // What the AI gave in the QA run: no client, the child and the practice as parties, and role words twice.
    const read = [
      person("landlord", "landlord", "opponent"),
      person("Clydeview Lettings Ltd", "landlord's agent; letting agent", "opponent"),
      person("letting agent", "letting agent", "opponent"),
      person("Callum MacLeod", "client's son and person affected by asthma"),
      person("son", "son", "other"),
      person("Dr A. Fraser", "GP"),
      person("Partick Medical Practice", "medical practice"),
    ];
    const people = checkedPeople(withoutUnnamedTwins(read), { messages: [story] });

    it("lists the client as the client, citing where they gave their name", () => {
      const euan = people.find(p => p.name === "Euan MacLeod");
      expect(euan?.kind).to.equal("client");
      expect(euan?.role).to.equal("client");
      expect(euan?.sources).to.deep.equal([client("m1")]);
    });

    it("lists each person once, under their name", () => {
      expect(people.map(p => p.name)).to.deep.equal(["Euan MacLeod", "landlord", "Clydeview Lettings Ltd", "Callum MacLeod", "Dr A. Fraser", "Partick Medical Practice"]);
    });

    it("keeps the child, the GP and the practice out of Parties", () => {
      expect(kinds(people)).to.deep.include.members([["Callum MacLeod", "other"], ["Dr A. Fraser", "other"], ["Partick Medical Practice", "other"]]);
      expect(partiesOf(people).map(p => p.name)).to.deep.equal(["Euan MacLeod", "landlord", "Clydeview Lettings Ltd"]);
      const fields = deriveFormFields({ people, timeline: [], goals: [], relationship: [], roleAndTerms: [], reasonGiven: [], typeOfAction: ["Property"], venue: "Scotland" });
      expect(fields.parties.map(p => p.name)).to.deep.equal(["Euan MacLeod", "landlord", "Clydeview Lettings Ltd"]);
      expect(fields.opponents?.map(p => p.name)).to.deep.equal(["landlord", "Clydeview Lettings Ltd"]);
    });

    it("tells the AI the same rules", () => {
      const prompt = buildIntakePrompt({ tenantCode: "UK", caseDetails: { title: "Mould", caseAreas: [], ukJurisdiction: null, where: null, side: null, notes: null }, parties: [], messages: [story], documents: [], documentExcerpts: "", today: "2026-12-28" });
      expect(prompt).to.include("never their child or relative");
      expect(prompt).to.include("never \"opponent\"");
      expect(prompt).to.include("never a second entry for the word");
      expect(prompt).to.include("\"the client's son\", not \"his son\"");
    });
  });

  describe("relatives, doctors and clinics", () => {
    it("takes a clinic off the other side when someone else is on it (KR)", () => {
      const read = [person("Reverb Commerce Co., Ltd.", "employer", "opponent"), person("Seo Dong-jin", "team lead", "opponent"), person("OO Psychiatry Clinic", "clinic that issued the diagnosis", "opponent")];
      expect(kinds(withoutNonParties(read))).to.deep.equal([["Reverb Commerce Co., Ltd.", "opponent"], ["Seo Dong-jin", "opponent"], ["OO Psychiatry Clinic", "other"]]);
      expect(kinds(withoutNonParties([person("OO정신건강의학과", "진단서 발급", "unknown")]))).to.deep.equal([["OO정신건강의학과", "other"]]);
    });

    it("keeps a clinic or a relative who is the other side", () => {
      expect(kinds(withoutNonParties([person("St Mungo Hospital", "hospital that treated the client", "opponent")]))).to.deep.equal([["St Mungo Hospital", "opponent"]]);
      expect(kinds(withoutNonParties([person("Arnel", "brother; the borrower", "opponent"), person("Ate Josie", "lender", "opponent")]))).to.deep.equal([["Arnel", "opponent"], ["Ate Josie", "opponent"]]);
      expect(kinds(withoutNonParties([person("Hanbit Hospital", "employer", "opponent"), person("Kim", "manager", "opponent")]))).to.deep.equal([["Hanbit Hospital", "opponent"], ["Kim", "opponent"]]);
    });

    it("never makes the client's relative the client", () => {
      expect(kinds(withoutNonParties([person("Callum", "tenant's son", "client")]))).to.deep.equal([["Callum", "other"]]);
      expect(kinds(withoutNonParties([person("Euan", "tenant", "client")]))).to.deep.equal([["Euan", "client"]]);
    });

    it("leaves witnesses as witnesses", () => {
      expect(kinds(withoutNonParties([person("Mrs Reid", "neighbour who saw the mould", "witness"), person("Mum", "mother who saw the letter", "witness")]))).to.deep.equal([["Mrs Reid", "witness"], ["Mum", "witness"]]);
    });
  });

  describe("role words", () => {
    it("folds a role word into the one named person who has it", () => {
      expect(withRoleWordsFolded([person("son", "son", "other", "m2"), person("Callum", "client's son", "other")]).map(p => [p.name, p.sources.length])).to.deep.equal([["Callum", 2]]);
      expect(withRoleWordsFolded([person("GP", "GP", "other"), person("Dr A. Fraser", "the family's GP", "other")]).map(p => p.name)).to.deep.equal(["Dr A. Fraser"]);
      expect(withRoleWordsFolded([person("아들", "아들", "other"), person("이민준", "의뢰인의 아들", "other")]).map(p => p.name)).to.deep.equal(["이민준"]);
    });

    it("keeps the word when it could be someone else", () => {
      expect(withRoleWordsFolded([person("son", "son", "other"), person("Callum", "elder son", "other"), person("Ross", "younger son", "other")])).to.have.length(3);
      expect(withRoleWordsFolded([person("agent", "agent", "opponent"), person("Ayr Homes", "former letting agent", "opponent")])).to.have.length(2);
      expect(withRoleWordsFolded([person("colleague", "colleague"), person("Park", "colleague")])).to.have.length(2);
      expect(withRoleWordsFolded([person("son", "son", "other"), person("Callum", "tenant", "client")])).to.have.length(2);
      expect(withRoleWordsFolded([person("son", "son", "other"), person("Season Lettings", "letting agent", "opponent")])).to.have.length(2);
    });
  });

  describe("the client", () => {
    it("makes the person who introduces themselves, or has the account's name, the client", () => {
      const people = [person("Josefina Reyes", "sender of the demand letter"), person("Arnel Villanueva", "borrower", "opponent")];
      expect(kinds(withClient(people, { messages: [said("m1", "Ako si Josefina Reyes. Hindi pa nagbabayad si Arnel.")] }))[0]).to.deep.equal(["Josefina Reyes", "client"]);
      expect(kinds(withClient(people, { messages: [said("m1", "My neighbour owes me money.")], accountName: "Josefina Reyes" }))[0]).to.deep.equal(["Josefina Reyes", "client"]);
    });

    it("adds the name the client gave, from a message or the case form, in the file's language", () => {
      const opponents = [person("Reverb Commerce", "employer", "opponent")];
      const fromChat = withClient(opponents, { messages: [said("m1", "제 이름은 최윤아입니다. 팀장이 폭언을 했어요.")], language: "ko" });
      expect([fromChat[0]!.name, fromChat[0]!.role, fromChat[0]!.kind, fromChat[0]!.sources[0]!.messageId]).to.deep.equal(["최윤아", "의뢰인", "client", "m1"]);
      const fromForm = withClient(opponents, { messages: [], notes: "What happened: My name is Choi Yun-a and my team lead shouted at me." });
      expect([fromForm[0]!.name, fromForm[0]!.sources[0]!.kind]).to.deep.equal(["Choi Yun-a", "CASE_DETAILS"]);
      const byAccount = withClient(opponents, { messages: [said("m1", "Josefina Reyes here, my neighbour won't pay.")], accountName: "Josefina Reyes" });
      expect(byAccount[0]!.name).to.equal("Josefina Reyes");
    });

    it("invents nobody and doesn't move a helper or witness", () => {
      const opponents = [person("Reverb Commerce", "employer", "opponent")];
      expect(withClient(opponents, { messages: [said("m1", "My manager shouted at me.")], accountName: "UK2" })).to.equal(opponents);
      expect(withClient(opponents, { messages: [said("m1", "My manager shouted at me.")], accountName: "Choi Yun-a" })).to.equal(opponents);
      const helper = [person("Maria Santos", "daughter helping her mother", "other"), ...opponents];
      expect(withClient(helper, { messages: [said("m1", "My name is Maria Santos, I'm writing for my mother.")] })).to.equal(helper);
      expect(withClient(opponents, { messages: [said("m1", "I'm Very Upset about this.")] })).to.equal(opponents);
      const known = [person("Euan", "tenant", "client")];
      expect(withClient(known, { messages: [said("m1", "My name is Someone Else.")] })).to.equal(known);
    });
  });

  describe("wording", () => {
    it("says the client where the source gave no gender", () => {
      expect(withoutGuessedGender("The client is concerned that his son's asthma has got worse.", "I'm worried my son's asthma has got worse")).to.equal("The client is concerned that the client's son's asthma has got worse.");
      expect(withoutGuessedGender("His landlord told her to leave by Friday.", "my landlord told me to leave by Friday")).to.equal("The client's landlord told the client to leave by Friday.");
      expect(withoutGuessedGender("She paid her rent on time.", "I paid my rent on time")).to.equal("The client paid the client's rent on time.");
      expect(withoutGuessedGender("The landlord said he would fix it.", "my landlord said he would fix it")).to.equal("The landlord said he would fix it.");
      expect(rewordingOf("The client says his son's bedroom has mould.", "my son's bedroom has mould")).to.equal("The client says the client's son's bedroom has mould.");
    });

    it("shows a reworded line once however many clauses it came from", () => {
      const story = said("m1", "I am the tenant of the flat. I rent the flat. I've rented the flat since March 2024. The flat is rented by me. I'm the one renting the flat.");
      const clauses = ["I am the tenant of the flat", "I rent the flat", "The flat is rented by me", "I'm the one renting the flat"];
      const reply = JSON.stringify({ relationship: clauses.map(text => ({ text, display: "The client rents the flat.", sources: ["M1"] })) });
      const parsed = parseIntakeReply(reply, [], [story])!;
      expect(parsed.relationship.map(r => [r.display, r.sources.length])).to.deep.equal([["The client rents the flat.", 1]]);
    });
  });

  describe("region", () => {
    const placed = (text: string, raw: Record<string, unknown>) => parseIncidentTown([{ sentence: 1, sources: ["M1"], ...raw }], [said("m1", text)]);

    it("gives the part of the UK a town or the client names", () => {
      expect(placed("The flat is in Glasgow.", { text: "Glasgow", ukJurisdiction: null })?.ukJurisdiction).to.equal("Scotland");
      expect(placed("It's in Scotland.", { text: "Scotland", ukJurisdiction: null })?.ukJurisdiction).to.equal("Scotland");
      expect(placed("The flat is in Glasgow.", { text: "Glasgow", ukJurisdiction: "Scotland" })?.ukJurisdiction).to.equal("Scotland");
      expect(placed("The flat is in Springfield.", { text: "Springfield", ukJurisdiction: null })?.ukJurisdiction).to.equal(null);
      expect(incidentTownInstruction(true)).to.include("Glasgow is in Scotland");
      expect(incidentTownInstruction(false)).to.include("\"region\"");
    });

    it("keeps the region apart from the town off the UK site", () => {
      expect(placed("Nangyari ito sa Antipolo City, Rizal.", { text: "Antipolo City, Rizal" })).to.include({ text: "Antipolo City, Rizal", region: "Rizal" });
      expect(placed("Nasa Antipolo City sa Rizal ang bahay.", { text: "Antipolo City", region: "Rizal" })).to.include({ text: "Antipolo City", region: "Rizal" });
      expect(placed("회사는 수원에 있어요.", { text: "수원", region: "경기도" })).to.not.have.property("region");
      expect(placed("회사는 경기도 수원에 있어요.", { text: "수원", region: "경기도" })).to.include({ text: "수원", region: "경기도" });
      expect(placed("회사는 서울특별시 강남구에 있어요.", { text: "서울특별시 강남구" })).to.include({ region: "서울특별시" });
      expect(statedRegion("", "Quezon City", ["Sa Quezon City ito."])).to.equal(null);
      expect(statedRegion("", "Seoul", ["My office is in Seoul."])).to.equal("Seoul");
    });

    it("reads a part of the UK the client gave in answer", () => {
      const asked = said("a1", "Which part of the UK is the flat in?", "ai");
      expect(answeredUkRegion([said("m1", "Black mould in my flat."), asked, said("m2", "Scotland")])).to.equal("Scotland");
      expect(answeredUkRegion([asked, said("m2", "It's in Scotland, near the river.")])).to.equal("Scotland");
      expect(answeredUkRegion([said("m1", "My sister lives in England and visits a lot, and she saw the mould when she came to stay last month.")])).to.equal(null);
      expect(answeredUkRegion([asked, said("m2", "We moved from Glasgow to London last year.")])).to.equal(null);
    });
  });
});

import { expect } from "chai";
import { readConversationProposal, chooseFiling, withoutSuggestedReplies } from "../src/utils/client-conversation-turn";
import { leftOutContent, filingPassage, offCaseReason, filedContent, chooseScopedFiling, reviewedFilingPassage, refersToEarlierPassage } from "../src/utils/conversation-filing";

describe("account conversation filing", () => {
  it("keeps actual answers and extra client wording while excluding earlier suggested questions and actions from evidence", () => {
    const old = "Where could I check the date?";
    const action = "Group the inspection photos by room";
    const offered = new Set([old, action, "Yes", "by email"]);
    expect(withoutSuggestedReplies(old + " The letter arrived on Monday.", offered)).to.equal("The letter arrived on Monday.");
    expect(withoutSuggestedReplies(action + " The photo was taken on Friday.", offered)).to.equal("The photo was taken on Friday.");
    expect(withoutSuggestedReplies("by email", offered)).to.equal("by email");
    expect(withoutSuggestedReplies("Yes", offered)).to.equal("Yes");
  });

  function reviewed(text: string, evidence: string, passages: "all" | string[] = "all") {
    return reviewedFilingPassage(text, filingPassage(text, []), { destination: "new", evidence, passages, documentIds: [], duration: "turn" });
  }
  it("requires an earlier candidate to be distinguishable from other account passages before copying it", () => {
    const red = "The red envelope arrived.", blue = "The blue envelope arrived.";
    const candidates = [{ id: "red", text: red }, { id: "blue", text: blue }];
    expect(refersToEarlierPassage("That envelope is about my claim.", red, [], candidates.filter(c => c.id !== "red").map(c => c.text))).to.equal(false);
    expect(refersToEarlierPassage("The red envelope is about my claim.", red, [], [blue])).to.equal(true);
    expect(refersToEarlierPassage("The red envelope is about my claim.", blue, [], [red])).to.equal(false);
  });
  it("files agreed and directly sourced personal accounts without requiring a pronoun or predetermined predicate", () => {
    for (const [text, evidence] of [
      ["퇴근길에 횡단보도에서 자전거에 치였어요. 치료비 영수증을 받았어요.", "횡단보도에서 자전거에 치였어요"],
      ["Arrived at the studio at six. Found the padlock changed and the instruments gone.", "Found the padlock changed"],
      ["Naaksidente sa tawiran kahapon. May resibo ng ospital.", "Naaksidente sa tawiran kahapon"],
    ]) expect(chooseScopedFiling(null, "personal", reviewed(text, evidence))).to.equal("new");
  });
  it("keeps a greeting, bare upload, unsupported destination, disputed reading or hypothetical outside a new case", () => {
    for (const text of ["안녕하세요!", "Hello!", "Magandang umaga!", "Here is a letter.", "첨부한 파일입니다.", "What if a tenant lost a key?"]) {
      expect(chooseScopedFiling(null, "personal", reviewed(text, text))).not.to.equal("new");
    }
    const example = "Was locked out on Tuesday.";
    expect(chooseScopedFiling(null, "unclear", reviewed(example, example))).not.to.equal("new");
    const disputed = reviewedFilingPassage(example, filingPassage(example, []), { destination: "current", evidence: example,
      passages: "all", documentIds: [], duration: "turn" });
    expect(chooseScopedFiling("case", "private", disputed)).to.equal("declined");
    expect(chooseScopedFiling("case", "unclear", disputed)).to.equal("pending");
    expect(chooseScopedFiling(null, "personal", reviewed(example, "A private statement elsewhere"))).not.to.equal("new");
    const visible = "The broken lock was reported.", excluded = "Keep the access number off the record.";
    expect(chooseScopedFiling(null, "personal", reviewed(excluded + " " + visible, excluded, [visible]))).not.to.equal("new");
  });
  it("verifies each line of joined quotes against the original approved regions", () => {
    const first = "Please correct that to 21 chairs.", next = "Gil only drove me there.";
    const text = first + " " + next;
    const result = reviewed(text, first, [first + "\n" + next]);
    expect(result.text).to.equal(text);
    expect(result.full).to.equal(true);
    const middle = first + " Owner-only aside. " + next;
    expect(reviewed(middle, first, [first + "\n" + next]).text).to.equal(first + "\n" + next);
    const mixed = "Please file the invoice. Keep my calendar private.";
    expect(reviewed(mixed, "Please file the invoice.", ["Please file the invoice.\nKeep my calendar private."]).text).to.equal("");
    expect(reviewed(text, first, [first + "\nGil drove me home."]).text).to.equal("");
  });
  it("files a client's goal, own question or example in their open case once the reviewer quotes it (#927)", () => {
    const inCase = (connection: any, text: string, review: object = {}) => chooseScopedFiling("case", connection,
      reviewedFilingPassage(text, filingPassage(text, []), { destination: "current", evidence: text, passages: "all", documentIds: [], duration: "turn", ...review }));
    const goal = "Gusto ko lang mabawi ang pera ko. Small claims ba ito?";
    for (const connection of ["current", "general", "personal"]) expect(inCase(connection, goal)).to.equal("current");
    expect(inCase("private", goal)).to.equal("declined");
    expect(inCase("unclear", goal)).to.equal("pending");
    expect(inCase("separate", goal)).to.equal("pending");
    expect(inCase("current", goal, { destination: "general", evidence: null })).to.equal("general");
    const example = "He insults me at work. For example, he called me useless on Monday.";
    for (const text of [example, "What if he never pays me back?", "만약 집주인이 보증금을 안 돌려주면 어떻게 하나요?", "Paano kung hindi niya ako bayaran?"]) {
      for (const connection of ["current", "general"]) expect(inCase(connection, text), text).to.equal("current");
      expect(inCase("general", text, { destination: "general", evidence: null })).to.equal("general");
    }
    // The writer's reading of a wish for privacy holds, whatever else is asked for.
    expect(inCase("private", "Please file the insurance claim for me. I would rather nobody knew.")).to.equal("declined");
    expect(inCase("private", "Please file the insurance claim for me. I would rather nobody knew.", { passages: ["Please file the insurance claim for me."],
      evidence: "Please file the insurance claim for me." })).to.equal("declined");
    const mixed = "Please save the invoice to my case. Keep my calendar private.";
    expect(inCase("private", mixed, { evidence: "Please save the invoice to my case.", passages: ["Please save the invoice to my case."] })).to.equal("current");
    expect(chooseScopedFiling(null, "personal", reviewed(example, example))).not.to.equal("new");
    expect(inCase("current", "This is hypothetical. What if a tenant lost a key?")).to.equal("general");
    for (const greeting of ["Hello!", "안녕하세요!", "Magandang umaga!"]) expect(inCase("general", greeting)).to.equal("general");
    for (const refusal of ["Do not add this to my case.", "제 사건 기록에 이 내용은 넣지 마세요.", "Huwag ilagay sa kaso ang sinabi ko."]) {
      for (const connection of ["current", "general", "personal"]) expect(inCase(connection, refusal)).to.equal("declined");
    }
  });
  it("gives back exactly the words that were left out, wherever they stood", () => {
    const text = "My locker is WILLOW-77. Add that I returned the camera. My dog is ill. Save the receipt.";
    const kept = ["Add that I returned the camera.", "Save the receipt."];
    const scope = { version: 1 as const, ranges: kept.map(k => [text.indexOf(k), text.indexOf(k) + k.length] as [number, number]), documentIds: [], paused: false, full: false };
    expect(leftOutContent(text, scope)).to.equal("My locker is WILLOW-77.\nMy dog is ill.");
    expect(leftOutContent(text, { ...scope, ranges: [[0, text.length]] })).to.equal("");
    expect(leftOutContent(text, { ...scope, ranges: [] })).to.equal(text);
  });
  it("tells a review it couldn't use from the client's own refusal", () => {
    const text = "I saw a psychiatrist.", ask = "Please leave my diagnosis aside.";
    const read = (words: string, review?: any) => reviewedFilingPassage(words, filingPassage(words, []), review && { passages: "all", documentIds: [], duration: "turn", ...review });
    expect(read(text).undecided).to.equal(true);
    expect(read(text, { destination: "current", evidence: "I have seen a psychiatrist" }).undecided).to.equal(true);
    const refused = read(ask, { destination: "unfiled", evidence: ask });
    expect([refused.undecided, refused.record.withheld]).to.deep.equal([undefined, true]);
    // A reader that was limiting the scope is never followed by one who could widen it.
    const pause = read(text, { destination: "current", evidence: "not their words", duration: "pause" });
    expect([pause.undecided, pause.record.withheld, pause.text]).to.deep.equal([undefined, true, ""]);
    expect(read(text + " " + ask, { destination: "current", evidence: text, passages: ["I saw a Psychiatrist."] }).undecided).to.equal(undefined);
    expect(read(text, { destination: "current", evidence: "not their words", passages: [text] }).undecided).to.equal(true);
    const rule = read("Keep this private. " + text);
    expect([rule.undecided, rule.record.withheld]).to.deep.equal([undefined, true]);
    const why = (filing: string, passage: any, words: string, filedCaseId: string | null = null) => offCaseReason({ filing, filedCaseId }, passage?.record ?? null, words);
    expect(why("declined", read(text), text)).to.equal("unsure");
    expect(why("declined", refused, ask)).to.equal("private");
    expect(why("declined", null, "Keep this private.")).to.equal("private");
    expect(why("general", read(text), text)).to.equal("general");
    expect(why("general", read("Keep this private. " + text, { destination: "general", evidence: null }), text)).to.equal("private");
    expect(why("pending", read(text), text)).to.equal("unsure");
    expect(why("pending", rule, "Keep this private. " + text)).to.equal("unsure");
    expect(why("filed", read(text, { destination: "current", evidence: text }), text, "case")).to.equal(null);
    expect(why("filed", read(text + " " + ask, { destination: "current", evidence: text, passages: [text] }), text + " " + ask, "case")).to.equal("partial");
  });
  it("keeps a file that is on the case already with a message filed whole, unless it was withheld", () => {
    const text = "I was diagnosed with adjustment disorder.", doc = { id: "a", name: "certificate.pdf" };
    const review: any = { destination: "current", evidence: text, passages: "all", documentIds: [], duration: "turn" };
    const read = (d: object, held = new Set<string>()) => reviewedFilingPassage(text, filingPassage(text, [{ ...doc, ...d }], false, held), review);
    expect([read({ inCase: true }).full, read({ inCase: true }).documentIds]).to.deep.equal([true, ["a"]]);
    expect(read({}).documentIds).to.deep.equal([]);
    expect(read({ inCase: true }, new Set(["a"])).documentIds).to.deep.equal([]);
  });
  it("recovers provider prose containing literal line breaks without accepting malformed structure", () => {
    const reply = '자료를 "확인"해요.\n다음\t단계는 C:\\docs 입니다.';
    const malformed = JSON.stringify({ reply, connection: "personal" }).replace("\\n", "\n").replace("\\t", "\t");
    expect(readConversationProposal(malformed).reply).to.equal(reply);
    expect(() => readConversationProposal(malformed + "extra")).to.throw();
    expect(() => readConversationProposal(malformed.replace(',"connection"', ' "connection"'))).to.throw();
  });
  it("requires the client's words to authorize a case even if the model calls a turn personal", () => {
    for (const text of ["Do not open a file about my injury.", "제 사건 파일에 이 내용은 남기지 마세요.",
      "Huwag isama sa kaso ang pangalan ko.", "This is hypothetical. I want a sample letter."]) {
      const passage = filingPassage(text, []);
      expect(chooseScopedFiling(null, "personal", passage)).not.to.equal("new");
    }
  });
  it("keeps the approved source and explicitly selected document when an aside is private", () => {
    const text = "Save receipt.pdf to my case. Please add that I returned the camera. Keep diary.pdf private. My locker is WILLOW-77.";
    const docs = [{ id: "a", name: "receipt.pdf" }, { id: "b", name: "diary.pdf" }];
    const scope = filingPassage(text, docs);
    expect(filedContent(text, scope.record)).to.equal("Save receipt.pdf to my case. Please add that I returned the camera.");
    expect(scope.documentIds).to.deep.equal(["a"]);
    expect(scope.full).to.equal(false);
  });
  it("keeps a greeting or a letter without known ownership in chat", () => {
    expect(chooseFiling(null, "general")).to.equal("general");
    expect(chooseFiling(null, "unclear")).to.equal("candidate");
    expect(chooseFiling(null, "private")).to.equal("declined");
    expect(chooseFiling("case-a", "private")).to.equal("declined");
  });
  it("files an anticipated personal issue and holds an unrelated issue outside a case", () => {
    expect(chooseFiling(null, "personal")).to.equal("new");
    expect(chooseFiling("case-a", "separate")).to.equal("pending");
    expect(chooseFiling("case-a", "current")).to.equal("current");
    expect(chooseFiling("case-a", "general")).to.equal("general");
  });
  it("rejects an invalid decision and keeps generated drafts separate from the account", () => {
    expect(() => readConversationProposal('{"reply":"Hi","connection":"wrong"}')).to.throw();
    const proposal = readConversationProposal(
      JSON.stringify({
        reply: "Here is a draft.",
        connection: "current",
        draft: "I intend to reply.",
        suggestions: ["Edit the dates"],
        relatedTurnIds: [],
      }),
    );
    expect(proposal.reply).to.equal("Here is a draft.");
    expect(proposal.draft).to.equal("I intend to reply.");
    const varied = readConversationProposal(JSON.stringify({ connection: "general", reply: "Here is the outline.",
      suggestions: [null, "Use the outline"], editableDraft: "Date and sender", commentary: true, relatedTurnIds: ["unknown"] }));
    expect(varied).to.include({ draft: "Date and sender", reply: "Here is the outline." });
    expect(varied.relatedTurnIds).to.be.empty;
    expect(varied.suggestions).to.deep.equal(["Use the outline"]);
  });
});

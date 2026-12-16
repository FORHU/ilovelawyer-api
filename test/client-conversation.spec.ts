import { expect } from "chai";
import { readConversationProposal, chooseFiling, withoutSuggestedReplies } from "../src/utils/client-conversation-turn";
import { filingPassage, filedContent, chooseScopedFiling, reviewedFilingPassage, refersToEarlierPassage } from "../src/utils/conversation-filing";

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

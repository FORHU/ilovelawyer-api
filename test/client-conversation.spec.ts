import { expect } from "chai";
import { readConversationProposal, chooseFiling } from "../src/utils/client-conversation-turn";

describe("account conversation filing", () => {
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
  });
});

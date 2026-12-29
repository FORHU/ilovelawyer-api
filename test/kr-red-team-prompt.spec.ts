import { expect } from "chai";
import { describe, it } from "mocha";
import { buildKRRedTeamPrompt } from "../src/legal/kr/prompts/red-team.prompt";
import type { RedTeamPromptData } from "../src/constants/red-team.constants";

const data: RedTeamPromptData = {
  caseName: "[테스트] 김서연 v. 박정호",
  actionType: null,
  jurisdiction: "서울중앙지방법원",
  parties: [],
  legalIssues: [],
  weaknesses: [],
  documents: [],
  timeline: [],
  contradictions: [],
  witnesses: [],
  damages: [],
  damagesTotals: null,
} as unknown as RedTeamPromptData;

describe("KR red team prompt", () => {
  it("gives Korean headings to a Korean assessment", () => {
    const prompt = buildKRRedTeamPrompt(data, "ko");
    expect(prompt).to.include("### 1. 절차상 공격");
    expect(prompt).to.include("### 4. 청구액 감액 및 화해 현실 점검");
    expect(prompt).not.to.include("### 1. Procedural Ambushes");
  });

  it("keeps English headings for an English assessment", () => {
    expect(buildKRRedTeamPrompt(data, "en")).to.include("### 1. Procedural Ambushes");
  });

  it("keeps internal names out of the prose and ends without a question", () => {
    const prompt = buildKRRedTeamPrompt(data, "ko");
    expect(prompt).not.to.include("Leave riskOfLoss null");
    expect(prompt).to.include("Do not write the bracketed section names");
    expect(prompt).to.include("do not ask the user a question");
  });
});

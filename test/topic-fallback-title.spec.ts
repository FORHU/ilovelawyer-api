import { expect } from "chai";
import { describe, it } from "mocha";
import { splitIntoTopics } from "../src/utils/response-parser";

describe("splitIntoTopics fallback title", () => {
  it("names a Korean answer's untitled opening section in Korean", () => {
    const topics = splitIntoTopics("임대차 종료일이 서로 다릅니다.\n\n## 종료일\n계약서는 2월 28일입니다.\n\n## 열쇠 반환\n3월 5일입니다.");
    expect(topics?.map((t) => t.title)).to.deep.equal(["주제 1", "종료일", "열쇠 반환"]);
  });

  it("keeps Topic N for an English answer", () => {
    const topics = splitIntoTopics("The dates differ.\n\n## End date\nFeb 28.\n\n## Keys\nMar 5.");
    expect(topics?.[0]?.title).to.equal("Topic 1");
  });
});

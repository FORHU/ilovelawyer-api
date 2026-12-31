import { expect } from "chai";
import { describe, it, afterEach } from "mocha";
import { mediaBody, type SegmentMedia } from "../src/utils/chat-wonder-video";

const media: SegmentMedia = {
  caseDocumentId: "doc-1",
  segmentIndex: 0,
  startSec: 0,
  endSec: 18,
  frameCount: 36,
  fps: 2,
  hasAudio: true,
  timedTranscript: "",
  soundNotes: null,
};

describe("Video analysis: the API's own address for Chat Wonder", () => {
  const before = process.env.ILOVELAWYER_API_BASE;
  afterEach(() => {
    if (before === undefined) delete process.env.ILOVELAWYER_API_BASE;
    else process.env.ILOVELAWYER_API_BASE = before;
  });

  it("sends api_base with each part when the deploy set ILOVELAWYER_API_BASE", () => {
    process.env.ILOVELAWYER_API_BASE = "https://api.ilovelawyer.com/";
    expect(mediaBody(media).api_base).to.equal("https://api.ilovelawyer.com");
  });

  it("sends no api_base when it is unset, so Chat Wonder uses its own setting", () => {
    delete process.env.ILOVELAWYER_API_BASE;
    expect(mediaBody(media)).to.not.have.property("api_base");
  });
});

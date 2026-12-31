/** Legal Terminal plan, change 9: the JSON panes that read only their own prompt ask Chat Wonder
 * for its light extraction mode (one plain model call, no tools); everything else does not. */
import { expect } from "chai";
import { after, before, beforeEach, describe, it } from "mocha";
import { AddressInfo } from "net";
import WebSocket, { WebSocketServer } from "ws";
import * as config from "../src/config";
import { streamChatWonderMessage, wantsLightExtraction } from "../src/utils/chatWonder";
import type { TraceSource } from "../src/constants/trace.constants";

describe("Chat Wonder WS payload: light_extraction", () => {
  let server: WebSocketServer;
  let received: any[];
  const original = { url: config.CHAT_WONDER_WS_URL, key: config.CHAT_WONDER_API_KEY };

  before(() => {
    server = new WebSocketServer({ port: 0 });
    server.on("connection", (socket: WebSocket) => {
      socket.on("message", (data) => {
        received.push(JSON.parse(String(data)));
        socket.send("[WITNESSES][][/WITNESSES]");
        socket.send("__END__");
      });
    });
    Object.assign(config, {
      CHAT_WONDER_WS_URL: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/chat-stream`,
      CHAT_WONDER_API_KEY: "local-light-extraction-fixture",
    });
  });
  after(() => {
    Object.assign(config, { CHAT_WONDER_WS_URL: original.url, CHAT_WONDER_API_KEY: original.key });
    server.close();
  });
  beforeEach(() => (received = []));

  it("sends light_extraction only when the pane asks for it", async () => {
    await streamChatWonderMessage("s1", "Extract the witnesses.", () => {}, undefined, undefined, undefined, "UK", undefined, undefined, undefined,
      { resolveOnAnswerEnd: true, skipLegalVerify: true, lightExtraction: true });
    await streamChatWonderMessage("s2", "What is the deadline?", () => {}, undefined, undefined, undefined, "UK", undefined, undefined, undefined,
      { resolveOnAnswerEnd: true });
    expect(received[0].light_extraction).to.equal(true);
    expect(received[1]).not.to.have.property("light_extraction");
  });

  it("is set for the text-only JSON panes by their trace, never for a grounded call or another pane", async () => {
    const trace = (source: TraceSource) => ({ source, caseId: "c1", userId: null, turnId: "t1" });
    for (const source of ["witnessExtract", "claimExtract", "damagesExtract", "citationGround", "theoryDiff", "witnessScoring", "caseScenes", "caseEvents"] as const) {
      expect(wantsLightExtraction({ trace: trace(source) }), source).to.equal(true);
    }
    for (const source of ["caseStrategy", "caseFindings", "caseReconstruction", "caseTheory", "crossExamination", "redTeam"] as const) {
      expect(wantsLightExtraction({ trace: trace(source) }), source).to.equal(false);
    }
    expect(wantsLightExtraction({ trace: trace("witnessExtract") }, ["doc-1"]), "attaches documents").to.equal(false);
    expect(wantsLightExtraction({ trace: trace("witnessExtract"), lightExtraction: false })).to.equal(false);
    expect(wantsLightExtraction(undefined)).to.equal(false);

    await streamChatWonderMessage("s3", "Extract the witnesses.", () => {}, undefined, undefined, undefined, "UK", undefined, undefined, undefined,
      { resolveOnAnswerEnd: true, trace: trace("witnessExtract") });
    expect(received[0].light_extraction).to.equal(true);
  });
});

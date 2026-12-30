/** Legal Terminal plan, change 9: the JSON panes that read only their own prompt ask Chat Wonder
 * for its light extraction mode (one plain model call, no tools); everything else does not. */
import { expect } from "chai";
import { after, before, beforeEach, describe, it } from "mocha";
import { readFileSync } from "node:fs";
import { AddressInfo } from "net";
import WebSocket, { WebSocketServer } from "ws";
import * as config from "../src/config";
import { streamChatWonderMessage } from "../src/utils/chatWonder";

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

  it("is asked for by the text-only extraction panes, never by a grounded one", () => {
    const uses = (file: string) => (readFileSync(`src/services/${file}.service.ts`, "utf8").match(/lightExtraction: true/g) ?? []).length;
    for (const file of ["witness-extract", "claim-extract", "citation-ground", "theory-diff", "witness-scoring"]) expect(uses(file), file).to.equal(2);
    expect(uses("damages-extract")).to.equal(1);
    // Scenes and events read their own prompt; the narrative is grounded in the documents.
    expect(uses("case-reconstruction")).to.equal(4);
    const narrative = readFileSync("src/services/case-reconstruction.service.ts", "utf8").split("\n").filter((l) => l.includes("undefined, grounding,"));
    expect(narrative.some((l) => l.includes("lightExtraction"))).to.equal(false);
    for (const file of ["case-strategy", "case-finding-ai", "missing-evidence-ai", "case-theory", "cross-examination", "red-team"]) expect(uses(file), file).to.equal(0);
  });
});

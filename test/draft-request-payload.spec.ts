/** Feature 11.2/11.3: the draft request reaches chat-wonder as `draft_request` (without the
 * template key, which stays with the API), and a [GENERATED_FILE_DATA] reply carries the draft's
 * text back. Chat Wonder is a local `ws` server, as in mind-map-data-frame.spec.ts; no DB. */
import { expect } from "chai";
import { describe, it, before, after, beforeEach } from "mocha";
import { AddressInfo } from "net";
import WebSocket, { WebSocketServer } from "ws";
import * as config from "../src/config";
import { streamChatWonderMessage } from "../src/utils/chatWonder";
import type { DraftRequest } from "../src/types/draft-request";

describe("draft_request on a chat turn", () => {
  let server: WebSocketServer;
  let payloads: any[];
  let afterEnd: string[];
  let originalWsUrl: string;

  before(() => {
    server = new WebSocketServer({ port: 0 });
    server.on("connection", (socket: WebSocket) => {
      socket.on("message", (raw) => {
        payloads.push(JSON.parse(raw.toString()));
        socket.send("Here is your demand letter.");
        socket.send("__END__");
        for (const frame of afterEnd) socket.send(frame);
        socket.send("[DONE]");
      });
    });
    const { port } = server.address() as AddressInfo;
    originalWsUrl = config.CHAT_WONDER_WS_URL;
    (config as any).CHAT_WONDER_WS_URL = `ws://127.0.0.1:${port}/chat-stream`;
  });

  after(() => {
    (config as any).CHAT_WONDER_WS_URL = originalWsUrl;
    server.close();
  });

  beforeEach(() => {
    payloads = [];
    afterEnd = [];
  });

  const request: DraftRequest = {
    templateKey: "ph-demand-letter",
    tool: "generate_legal_document",
    document_type: "demand_letter",
    fields: { sender_name: "Juan", recipient_name: "Maria" },
  };
  const stream = (opts?: { draftRequest?: DraftRequest }) =>
    streamChatWonderMessage("sess-1", "Draft a Demand Letter.", () => {}, undefined, undefined, "case-1", "PH", undefined, undefined, undefined, opts);

  it("sends only the tool to force, and only when asked", async () => {
    await stream({ draftRequest: request });
    await stream();
    // The form's values travel in user_input, which is masked; draft_request never repeats them.
    expect(payloads[0].draft_request).to.deep.equal({ tool: "generate_legal_document", document_type: "demand_letter" });
    expect(payloads[1]).to.not.have.property("draft_request");
  });

  it("returns the drafted document's text from chat-wonder's file frame", async () => {
    afterEnd = [`[GENERATED_FILE_DATA]${JSON.stringify({ success: true, content: "# DEMAND LETTER\n\nPay.", format: "docx", document_type: "demand_letter", document_name: "Demand Letter" })}`];
    const result = await stream({ draftRequest: request });
    expect(result.draftedDocument?.content).to.equal("# DEMAND LETTER\n\nPay.");
  });
});

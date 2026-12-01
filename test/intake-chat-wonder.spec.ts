/**
 * streamIntakeChatWonderMessage's WS payload — no real chat-wonder, no DB: a local `ws` server
 * stands in for chat-wonder (same pattern as test/chat-generation-queue.spec.ts), and the client
 * connects to it via a swapped-out config.CHAT_WONDER_WS_URL.
 */
import { expect } from "chai";
import { describe, it, before, after, beforeEach } from "mocha";
import { AddressInfo } from "net";
import WebSocket, { WebSocketServer } from "ws";
import * as config from "../src/config";
import { streamIntakeChatWonderMessage } from "../src/utils/intakeChatWonder";

describe("streamIntakeChatWonderMessage payload", () => {
  let server: WebSocketServer;
  let originalWsUrl: string;
  let received: string[];

  before(async () => {
    server = new WebSocketServer({ port: 0 });
    server.on("connection", (socket: WebSocket) => {
      socket.on("message", (data) => {
        received.push(data.toString());
        socket.send("ok__END__");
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
    received = [];
  });

  it("sends case_id and user_id on the chat payload", async () => {
    await streamIntakeChatWonderMessage("sess-1", "hello", () => {}, undefined, undefined, undefined, "case-1", "user-1");

    expect(received.length).to.equal(1);
    expect(JSON.parse(received[0])).to.include({ case_id: "case-1", user_id: "user-1" });
  });

  it("omits case_id and user_id when not provided, so the fields never leak a stale value", async () => {
    await streamIntakeChatWonderMessage("sess-1", "hello", () => {});

    const payload = JSON.parse(received[0]);
    expect(payload).to.not.have.property("case_id");
    expect(payload).to.not.have.property("user_id");
  });

  it("sends jurisdiction KR for a KR client, keeping the plain [intake] tag (Chat Wonder's intake_kr)", async () => {
    await streamIntakeChatWonderMessage("sess-1", "월급을 못 받았어요", () => {}, undefined, undefined, undefined, "case-1", "user-1", "KR");

    const payload = JSON.parse(received[0]);
    expect(payload.jurisdiction).to.equal("KR");
    expect(payload.user_input).to.equal("[intake] 월급을 못 받았어요");
  });

  it("marks masked Korean intake as client traffic on the wire", async () => {
    await streamIntakeChatWonderMessage("sess-1", "ID 900101-1234568", () => {}, "Doc 900101-1234568", undefined, undefined, "case-1", "user-1", "KR");

    expect(JSON.parse(received[0])).to.include({
      client_app: true, jurisdiction: "KR", user_input: "[intake] ID 900101-*******", document_context: "Doc 900101-*******",
    });
  });

  it("sends jurisdiction UK for a UK client, so chat-wonder's tenant language clamp has it (chat-wonder-v2-api#145)", async () => {
    await streamIntakeChatWonderMessage("sess-1", "hello", () => {}, undefined, undefined, undefined, "case-1", "user-1", "UK");

    expect(JSON.parse(received[0]).jurisdiction).to.equal("UK");
  });

  it("sends jurisdiction PH for a PH client, same reason", async () => {
    await streamIntakeChatWonderMessage("sess-1", "hello", () => {}, undefined, undefined, undefined, "case-1", "user-1", "PH");

    expect(JSON.parse(received[0]).jurisdiction).to.equal("PH");
  });

  it("sends no jurisdiction when no tenantCode is known at all", async () => {
    await streamIntakeChatWonderMessage("sess-1", "hello", () => {}, undefined, undefined, undefined, "case-1", "user-1");

    expect(JSON.parse(received[0])).to.not.have.property("jurisdiction");
  });
});

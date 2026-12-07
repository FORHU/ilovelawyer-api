/** chat-wonder-v2-api#145 (CW-6): chat-wonder-v2-api clamps the reply language to each tenant's
 * allowed set, reading the tenant off `ChatRequest.jurisdiction`. `callChatWonderRest` already
 * sends `payload.jurisdiction = tenantCode`; `streamChatWonderMessageOnce` — the WebSocket path
 * `/chat-stream` turns actually take — did not, so chat-wonder's clamp had nothing to read on a
 * live streamed turn. This pins that the WS payload now carries `jurisdiction` too.
 */
import { expect } from "chai";
import { describe, it, before, after, beforeEach } from "mocha";
import { createHmac } from "node:crypto";
import { createServer, Server } from "node:http";
import { AddressInfo } from "net";
import WebSocket, { WebSocketServer } from "ws";
import * as config from "../src/config";
import { callChatWonderRest, streamChatWonderMessage } from "../src/utils/chatWonder";
import { getCaseOutlookPromptBuilder } from "../src/legal/prompt-registry";

describe("Chat Wonder WS payload: tenant", () => {
  let server: WebSocketServer;
  let received: any[];
  let originalWsUrl: string;

  before(() => {
    server = new WebSocketServer({ port: 0 });
    server.on("connection", (socket: WebSocket) => {
      socket.on("message", (data) => {
        received.push(JSON.parse(String(data)));
        socket.send("The answer.");
        socket.send("__END__");
      });
    });
    originalWsUrl = config.CHAT_WONDER_WS_URL;
    (config as any).CHAT_WONDER_WS_URL = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/chat-stream`;
  });

  after(() => {
    (config as any).CHAT_WONDER_WS_URL = originalWsUrl;
    server.close();
  });

  beforeEach(() => {
    received = [];
  });

  it("sends the tenant as `jurisdiction` on the WS payload, matching the REST path", async () => {
    await streamChatWonderMessage("sess-1", "What is the deadline?", () => {}, undefined, undefined, undefined, "UK", undefined, undefined, undefined, {
      resolveOnAnswerEnd: true,
    });

    expect(received[0].jurisdiction).to.equal("UK");
  });

  it("omits `jurisdiction` when no tenantCode is known", async () => {
    await streamChatWonderMessage("sess-1", "What is the deadline?", () => {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      resolveOnAnswerEnd: true,
    });

    expect(received[0]).to.not.have.property("jurisdiction");
  });
});

describe("Signed KR Terminal analysis turns", () => {
  const secret = "synthetic-routing-key";
  let ws: WebSocketServer;
  let http: Server;
  let original: { CHAT_WONDER_API_KEY: string; CHAT_WONDER_API_URL: string; CHAT_WONDER_WS_URL: string };
  const turns: { path?: string; signature: string | string[] | undefined; body: any }[] = [];

  before(async () => {
    original = {
      CHAT_WONDER_API_KEY: config.CHAT_WONDER_API_KEY,
      CHAT_WONDER_API_URL: config.CHAT_WONDER_API_URL,
      CHAT_WONDER_WS_URL: config.CHAT_WONDER_WS_URL,
    };
    ws = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    ws.on("connection", (socket, request) => {
      socket.on("message", (data) => {
        turns.push({ path: request.url, signature: request.headers["x-routing-tenant"], body: JSON.parse(String(data)) });
        socket.send("분석 결과");
        socket.send("__END__");
      });
    });
    http = createServer(async (request, response) => {
      let data = "";
      for await (const chunk of request) data += chunk;
      turns.push({ path: request.url, signature: request.headers["x-routing-tenant"], body: JSON.parse(data) });
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ response: "분석 결과" }));
    });
    await Promise.all([
      new Promise<void>((resolve) => ws.once("listening", resolve)),
      new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve)),
    ]);
    Object.assign(config, {
      CHAT_WONDER_API_KEY: secret,
      CHAT_WONDER_API_URL: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
      CHAT_WONDER_WS_URL: `ws://127.0.0.1:${(ws.address() as AddressInfo).port}/chat-stream`,
    });
  });

  after(async () => {
    Object.assign(config, original);
    await Promise.all([
      new Promise<void>((resolve) => ws.close(() => resolve())),
      new Promise<void>((resolve) => http.close(() => resolve())),
    ]);
  });

  it("signs both normal lawyer routes and carries the KR persona input and reply locale", async () => {
    await streamChatWonderMessage("fixture", "[legal ai]\n한국어 분석", () => {}, undefined, undefined, undefined, "KR", undefined, undefined, "ko", { resolveOnAnswerEnd: true });
    const outlook = getCaseOutlookPromptBuilder("KR")({ language: "en", docs: [], findings: [], openRisks: [], contradictions: [], deadlines: [] });
    await callChatWonderRest(outlook, "fixture", undefined, "KR", { replyLanguage: "en" });

    expect(turns.map(({ path }) => path)).to.deep.equal(["/chat-stream", "/chat"]);
    for (const { signature, body } of turns) {
      const [, timestamp, digest] = /^routing-v2:KR:lawyers:(\d+):([a-f0-9]+)$/.exec(String(signature)) ?? [];
      expect(Number(timestamp)).to.be.closeTo(Math.floor(Date.now() / 1000), 10);
      expect(digest).to.equal(createHmac("sha256", secret).update(`routing-v2:KR:lawyers:${timestamp}`).digest("hex"));
      expect(body.jurisdiction).to.equal("KR");
      expect(body.client_app).not.to.equal(true);
    }
    expect(turns[0].body).to.include({ reply_language: "ko" });
    expect(turns[0].body.user_input).to.match(/^\[legal ai kr\]/);
    expect(turns[1].body).to.include({ reply_language: "en", client_app: false });
    expect(turns[1].body.user_input).to.match(/^\[legal ai\]/);
  });
});

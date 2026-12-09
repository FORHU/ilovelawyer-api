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
import { AUDIO_OVERVIEW_PROMPT } from "../src/services/audio-overview.service";

describe("Chat Wonder WS payload: tenant", () => {
  let server: WebSocketServer;
  let received: any[];
  let routingHeaders: (string | string[] | undefined)[];
  let originalWsUrl: string;
  let originalApiKey: string;
  const fakeApiKey = "local-chat-wonder-audio-fixture";

  before(() => {
    server = new WebSocketServer({ port: 0 });
    server.on("connection", (socket: WebSocket, upgrade) => {
      socket.on("message", (data) => {
        const request = JSON.parse(String(data));
        received.push(request);
        routingHeaders.push(upgrade.headers["x-routing-tenant"]);
        socket.send("The answer.");
        socket.send("__END__");
        if (request.audio_overview_language) {
          const turns = [
            { speaker: "HOST_A", text: request.audio_overview_language === "Korean" ? "계약서를 확인합니다." : "We review the contract." },
            { speaker: "HOST_B", text: request.audio_overview_language === "Korean" ? "통지 조항을 검토합니다." : "We check the notice clause." },
          ];
          socket.send(`[AUDIO_OVERVIEW_DATA]${JSON.stringify({ turns })}[DONE]`);
        }
      });
    });
    originalWsUrl = config.CHAT_WONDER_WS_URL;
    originalApiKey = config.CHAT_WONDER_API_KEY;
    (config as any).CHAT_WONDER_WS_URL = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/chat-stream`;
    (config as any).CHAT_WONDER_API_KEY = fakeApiKey;
  });

  after(() => {
    (config as any).CHAT_WONDER_WS_URL = originalWsUrl;
    (config as any).CHAT_WONDER_API_KEY = originalApiKey;
    server.close();
  });

  beforeEach(() => {
    received = [];
    routingHeaders = [];
  });

  it("sends the tenant as `jurisdiction` on the WS payload, matching the REST path", async () => {
    await streamChatWonderMessage("sess-1", "What is the deadline?", () => {}, undefined, undefined, undefined, "UK", undefined, undefined, undefined, {
      resolveOnAnswerEnd: true,
    });

    expect(received[0].jurisdiction).to.equal("UK");
    expect(received[0]).not.to.have.property("audio_overview_language");
  });

  for (const locale of ["Korean", "English"] as const) {
    it(`sends ${locale} only for the audio script and reads the original structured frame shape`, async () => {
      const result = await streamChatWonderMessage(
        "sess-kr", AUDIO_OVERVIEW_PROMPT, () => {}, "Synthetic contract.", undefined,
        "case-1", "KR", undefined, undefined, "en", { audioOverviewLanguage: locale },
      );
      expect(received[0]).to.include({
        type: "chat",
        session_id: "sess-kr",
        case_id: "case-1",
        jurisdiction: "KR",
        reply_language: "en",
        audio_overview_language: locale,
        document_context: "Synthetic contract.",
        use_full_legal_chain: false,
      });
      expect(received[0].user_input).to.include(AUDIO_OVERVIEW_PROMPT);
      expect(received[0].case_document_ids).to.deep.equal([]);
      const signedHeader = String(routingHeaders[0]);
      expect(signedHeader).to.match(/^routing-v2:KR:lawyers:\d+:[a-f0-9]{64}$/);
      const separator = signedHeader.lastIndexOf(":");
      expect(signedHeader.slice(separator + 1)).to.equal(
        createHmac("sha256", fakeApiKey).update(signedHeader.slice(0, separator)).digest("hex"),
      );
      expect(result.audioOverview?.map(({ speaker }) => speaker)).to.deep.equal(["HOST_A", "HOST_B"]);
      expect(result.audioOverview?.[0]?.text).to.equal(locale === "Korean" ? "계약서를 확인합니다." : "We review the contract.");
    });
  }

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

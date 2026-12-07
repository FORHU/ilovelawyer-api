/** chat-wonder-v2-api#145 (CW-6): chat-wonder-v2-api clamps the reply language to each tenant's
 * allowed set, reading the tenant off `ChatRequest.jurisdiction`. `callChatWonderRest` already
 * sends `payload.jurisdiction = tenantCode`; `streamChatWonderMessageOnce` — the WebSocket path
 * `/chat-stream` turns actually take — did not, so chat-wonder's clamp had nothing to read on a
 * live streamed turn. This pins that the WS payload now carries `jurisdiction` too.
 */
import { expect } from "chai";
import { describe, it, before, after, beforeEach } from "mocha";
import { AddressInfo } from "net";
import { createHmac } from "node:crypto";
import WebSocket, { WebSocketServer } from "ws";
import * as config from "../src/config";
import { streamChatWonderMessage } from "../src/utils/chatWonder";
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

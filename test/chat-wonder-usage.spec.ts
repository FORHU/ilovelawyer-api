/** The ESTIMATED LlmUsage row each Chat Wonder call writes (#402, epic #399): exactly one per call,
 * whatever its outcome, and the caller's result unchanged. Chat Wonder is a local `ws` server and
 * axios is stubbed, so there is no network, Postgres or Redis; LlmUsageRepo.create is captured.
 */
import { expect } from "chai";
import { describe, it, before, after, beforeEach, afterEach } from "mocha";
import { AddressInfo } from "net";
import axios from "axios";
import WebSocket, { WebSocketServer } from "ws";
import * as config from "../src/config";
import LlmUsageRepo from "../src/repositories/llm-usage.repository";
import { callChatWonderRest, categorizeDocument, generateTitleViaWs, streamChatWonderMessage } from "../src/utils/chatWonder";
import { parseReportedUsage, providerForModel, recordChatWonderUsage } from "../src/utils/chat-wonder-usage";
import { newTraceRun } from "../src/services/trace-collector.service";
import { runWithRequestContext } from "../src/lib/request-context";

const trace = (id: string, phase = "start") => `[TRACE]${JSON.stringify({ id, phase, tool: "search", label: "Searching" })}[/TRACE]`;

describe("Chat Wonder LlmUsage rows", () => {
  let server: WebSocketServer;
  let script: string[];
  let closeInstead: boolean;
  let received: any[];
  let originalWsUrl: string;
  let rows: any[];
  let restore: (() => void)[];

  before(() => {
    server = new WebSocketServer({ port: 0 });
    server.on("connection", (socket: WebSocket) => {
      socket.on("message", (data) => {
        received.push(JSON.parse(String(data)));
        if (closeInstead) return socket.close();
        for (const frame of script) socket.send(frame);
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
    script = [];
    closeInstead = false;
    received = [];
    rows = [];
    const create = LlmUsageRepo.create;
    const post = axios.post;
    const get = axios.get;
    restore = [
      () => ((LlmUsageRepo as any).create = create),
      () => ((axios as any).post = post),
      () => ((axios as any).get = get),
    ];
    (LlmUsageRepo as any).create = async (data: object) => {
      rows.push(data);
      return data;
    };
    (axios as any).get = async () => ({ data: { session_id: "sess-1" } });
  });

  afterEach(() => restore.forEach((fn) => fn()));

  describe("streamChatWonderMessage", () => {
    const usage = { feature: "chat", userId: "user-1", organizationId: "org-1", caseId: "case-1", consultationId: "c-1" };

    it("records one ESTIMATED row: input sent once per pass, output from the reply, passCount from the trace frames", async () => {
      script = [trace("t1"), trace("t1", "result"), trace("t2"), trace("t3"), "The answer.", "__END__"];
      const chunks: string[] = [];
      const result = await streamChatWonderMessage("sess-1", "What is the deadline?", (c) => chunks.push(c), undefined, undefined, undefined, "PH", undefined, undefined, undefined, {
        resolveOnAnswerEnd: true,
        usage,
      });

      expect(result.content).to.equal("The answer.");
      expect(rows).to.have.length(1);
      const sentChars = received[0].user_input.length;
      expect(rows[0]).to.include({
        provider: "OPENAI",
        via: "chat-wonder",
        model: null,
        source: "ESTIMATED",
        feature: "chat",
        passCount: 4,
        inputTokens: Math.ceil(sentChars / 4) * 4,
        outputTokens: Math.ceil("The answer.".length / 4),
        totalTokens: Math.ceil(sentChars / 4) * 4 + Math.ceil("The answer.".length / 4),
        userId: "user-1",
        organizationId: "org-1",
        caseId: "case-1",
        consultationId: "c-1",
        success: true,
      });
      expect(rows[0].durationMs).to.be.a("number");
    });

    it("counts a plain answer with no traces as one pass", async () => {
      script = ["Short.", "__END__"];
      await streamChatWonderMessage("sess-1", "Hi", () => {}, undefined, undefined, undefined, "PH", undefined, undefined, undefined, { resolveOnAnswerEnd: true, usage });
      expect(rows).to.have.length(1);
      expect(rows[0].passCount).to.equal(1);
    });

    it("counts what the payload carried, not only the question", async () => {
      script = ["Ok.", "__END__"];
      await streamChatWonderMessage("sess-1", "Q", () => {}, "x".repeat(4000), undefined, undefined, "PH", undefined, undefined, undefined, { resolveOnAnswerEnd: true, usage });
      expect(rows[0].inputTokens).to.be.at.least(1000);
    });

    it("records a failed call as success: false, still one row, and rethrows unchanged", async () => {
      closeInstead = true;
      let thrown: unknown;
      try {
        await streamChatWonderMessage("sess-1", "Hello", () => {}, undefined, undefined, undefined, "PH", undefined, undefined, undefined, { resolveOnAnswerEnd: true, usage });
      } catch (err) {
        thrown = err;
      }
      expect((thrown as Error).message).to.contain("closed the stream");
      expect(rows).to.have.length(1);
      expect(rows[0]).to.include({ success: false, outputTokens: 0, source: "ESTIMATED" });
      expect(rows[0].inputTokens).to.be.greaterThan(0);
    });

    it("records one row per attempt when the caller retries", async () => {
      closeInstead = true;
      for (let attempt = 0; attempt < 2; attempt++) {
        await streamChatWonderMessage("sess-1", "Hello", () => {}, undefined, undefined, undefined, "PH", undefined, undefined, undefined, { resolveOnAnswerEnd: true, usage }).catch(() => {});
      }
      expect(rows).to.have.length(2);
    });

    it("falls back to feature 'unknown' and the request context when the caller says nothing", async () => {
      script = ["Ok.", "__END__"];
      const context = { requestId: "r", ip: null, userAgent: null, userId: () => "ctx-user", organizationId: () => "ctx-org", tenantCode: () => null };
      await runWithRequestContext(context, () =>
        streamChatWonderMessage("sess-1", "Hello", () => {}, undefined, undefined, undefined, "PH", undefined, undefined, undefined, { resolveOnAnswerEnd: true }),
      );
      expect(rows[0]).to.include({ feature: "unknown", userId: "ctx-user", organizationId: "ctx-org" });
    });
  });

  describe("callChatWonderRest", () => {
    it("records one row with no passes, from the question and the reply", async () => {
      (axios as any).post = async () => ({ data: { response: "A reply of some length." } });
      const data = await callChatWonderRest("A question?", "sess-1", undefined, "PH", { usage: { feature: "citationProposition" } });

      expect(data.response).to.equal("A reply of some length.");
      expect(rows).to.have.length(1);
      expect(rows[0]).to.include({
        feature: "citationProposition",
        source: "ESTIMATED",
        passCount: null,
        inputTokens: Math.ceil("A question?".length / 4),
        outputTokens: Math.ceil("A reply of some length.".length / 4),
        success: true,
      });
    });

    it("records a failed call and rethrows", async () => {
      (axios as any).post = async () => {
        throw new Error("timeout");
      };
      let thrown: unknown;
      try {
        await callChatWonderRest("Q", "sess-1", undefined, "PH", { usage: { feature: "caseOutlook" } });
      } catch (err) {
        thrown = err;
      }
      expect((thrown as Error).message).to.equal("timeout");
      expect(rows).to.have.length(1);
      expect(rows[0]).to.include({ feature: "caseOutlook", success: false, outputTokens: 0 });
    });
  });

  describe("categorizeDocument", () => {
    it("records one row and returns the category as before", async () => {
      (axios as any).post = async () => ({ data: { category: "Contract" } });
      const category = await categorizeDocument("some text", "a.pdf", { userId: "user-1", caseId: "case-1" });
      expect(category).to.equal("Contract");
      expect(rows).to.have.length(1);
      expect(rows[0]).to.include({ feature: "documentCategorize", userId: "user-1", caseId: "case-1", success: true, passCount: null });
    });

    it("records a failure and still returns null instead of throwing", async () => {
      (axios as any).post = async () => {
        throw new Error("down");
      };
      expect(await categorizeDocument("some text", "a.pdf")).to.equal(null);
      expect(rows).to.have.length(1);
      expect(rows[0]).to.include({ feature: "documentCategorize", success: false });
    });
  });

  describe("generateTitleViaWs", () => {
    it("records one row for the title call", async () => {
      script = ["Employment: Dismissal", "__END__"];
      const title = await generateTitleViaWs("Title this", { userId: "user-1", consultationId: "c-1" });
      expect(title).to.equal("Employment: Dismissal");
      expect(rows).to.have.length(1);
      expect(rows[0]).to.include({
        feature: "title",
        userId: "user-1",
        consultationId: "c-1",
        passCount: null,
        outputTokens: Math.ceil("Employment: Dismissal".length / 4),
        success: true,
      });
    });

    it("records a socket close with no reply as a title call that produced nothing, once", async () => {
      closeInstead = true;
      await generateTitleViaWs("Title this").catch(() => {});
      expect(rows).to.have.length(1);
      expect(rows[0]).to.include({ feature: "title", outputTokens: 0 });
    });
  });

  describe("Chat Wonder's reported usage (#404)", () => {
    const block = {
      prompt_tokens: 5000, cached_input_tokens: 3000, completion_tokens: 400, total_tokens: 5400, call_count: 3, pass_count: 2, model: "gpt-x",
      routing_mode: "AUTO", decision_source: "race_corrected", by_model: [],
    };
    const frame = (data: unknown) => JSON.stringify({ type: "usage", session_id: "sess-1", data });
    const usage = { feature: "chat", userId: "user-1" };

    it("records one REPORTED row from the usage frame, with the model, cached tokens and passes", async () => {
      script = ["Answer.", "__END__", frame(block), "[DONE]"];
      const result = await streamChatWonderMessage("sess-1", "Q", () => {}, undefined, undefined, undefined, "PH", undefined, undefined, undefined, { usage });
      expect(result.content).to.equal("Answer.");
      expect(rows).to.have.length(1);
      expect(rows[0]).to.include({
        source: "REPORTED",
        via: "chat-wonder",
        model: "gpt-x",
        inputTokens: 5000,
        cachedInputTokens: 3000,
        outputTokens: 400,
        totalTokens: 5400,
        passCount: 2,
        feature: "chat",
        userId: "user-1",
        success: true,
        routingMode: "AUTO",
        decisionSource: "race_corrected",
      });
    });

    it("records null for routingMode/decisionSource when Chat Wonder doesn't send them (CW-9)", async () => {
      const olderBlock = { prompt_tokens: 100, completion_tokens: 10, model: "gpt-x" };
      script = ["Answer.", "__END__", frame(olderBlock), "[DONE]"];
      await streamChatWonderMessage("sess-1", "Q", () => {}, undefined, undefined, undefined, "PH", undefined, undefined, undefined, { usage });
      expect(rows[0]).to.include({ source: "REPORTED", routingMode: null, decisionSource: null });
    });

    it("falls back to the estimate when the stream carries no usage frame", async () => {
      script = ["Answer.", "__END__", "[DONE]"];
      await streamChatWonderMessage("sess-1", "Q", () => {}, undefined, undefined, undefined, "PH", undefined, undefined, undefined, { usage });
      expect(rows).to.have.length(1);
      expect(rows[0]).to.include({ source: "ESTIMATED", model: null, cachedInputTokens: null });
    });

    it("falls back to the estimate for a malformed usage frame, without throwing", async () => {
      script = ["Answer.", "__END__", frame({ prompt_tokens: "lots", completion_tokens: -1 }), "[DONE]"];
      await streamChatWonderMessage("sess-1", "Q", () => {}, undefined, undefined, undefined, "PH", undefined, undefined, undefined, { usage });
      expect(rows).to.have.length(1);
      expect(rows[0].source).to.equal("ESTIMATED");
    });

    it("records a REPORTED row for a resolveOnAnswerEnd call when the usage frame arrives before __END__ (the answer-phase frame)", async () => {
      const answerPhase = { prompt_tokens: 4000, cached_input_tokens: 1000, completion_tokens: 250, pass_count: 2, model: "gpt-5.6-luna" };
      script = [frame(answerPhase), "Answer.", "__END__", frame(block), "[DONE]"];
      const result = await streamChatWonderMessage("sess-1", "Q", () => {}, undefined, undefined, undefined, "PH", undefined, undefined, undefined, { resolveOnAnswerEnd: true, usage });
      expect(result.content).to.equal("Answer.");
      expect(rows).to.have.length(1);
      // The socket closed at __END__, so only the frame before it was seen.
      expect(rows[0]).to.include({ source: "REPORTED", model: "gpt-5.6-luna", inputTokens: 4000, cachedInputTokens: 1000, outputTokens: 250, passCount: 2 });
    });

    it("keeps the later usage frame when a turn sends one for the answer and one for the whole turn", async () => {
      const answerPhase = { prompt_tokens: 4000, cached_input_tokens: 1000, completion_tokens: 250, pass_count: 2, model: "gpt-5.6-luna" };
      script = [frame(answerPhase), "Answer.", "__END__", frame(block), "[DONE]"];
      await streamChatWonderMessage("sess-1", "Q", () => {}, undefined, undefined, undefined, "PH", undefined, undefined, undefined, { usage });
      expect(rows).to.have.length(1);
      expect(rows[0]).to.include({ source: "REPORTED", inputTokens: 5000, cachedInputTokens: 3000, outputTokens: 400, passCount: 2 });
    });

    it("stays ESTIMATED for a resolveOnAnswerEnd call against a Chat Wonder that sends usage only after __END__ (older builds)", async () => {
      script = ["Answer.", "__END__", frame(block), "[DONE]"];
      await streamChatWonderMessage("sess-1", "Q", () => {}, undefined, undefined, undefined, "PH", undefined, undefined, undefined, { resolveOnAnswerEnd: true, usage });
      expect(rows).to.have.length(1);
      expect(rows[0].source).to.equal("ESTIMATED");
    });

    it("records a REPORTED row from a REST reply's usage key and leaves the reply untouched", async () => {
      const reply = { response: "Hello.", usage: block };
      (axios as any).post = async () => ({ data: reply });
      const data = await callChatWonderRest("Q", "sess-1", undefined, "PH", { usage: { feature: "caseOutlook" } });
      expect(data).to.equal(reply);
      expect(rows).to.have.length(1);
      expect(rows[0]).to.include({ source: "REPORTED", model: "gpt-x", inputTokens: 5000, cachedInputTokens: 3000, outputTokens: 400, passCount: 2, feature: "caseOutlook" });
    });

    it("records an ESTIMATED row from a REST reply with a malformed usage key", async () => {
      (axios as any).post = async () => ({ data: { response: "Hello.", usage: "n/a" } });
      await callChatWonderRest("Q", "sess-1", undefined, "PH", { usage: { feature: "caseOutlook" } });
      expect(rows).to.have.length(1);
      expect(rows[0].source).to.equal("ESTIMATED");
    });

    it("records a REPORTED row for categorizeDocument when the response carries usage", async () => {
      (axios as any).post = async () => ({ data: { category: "Contract", usage: { prompt_tokens: 120, completion_tokens: 4, model: "gpt-y" } } });
      expect(await categorizeDocument("text", "a.pdf")).to.equal("Contract");
      expect(rows[0]).to.include({ source: "REPORTED", model: "gpt-y", inputTokens: 120, outputTokens: 4, cachedInputTokens: null, passCount: null });
    });

    it("sends the label language for a Korean case, and none otherwise", async () => {
      const bodies: Record<string, unknown>[] = [];
      (axios as any).post = async (_url: string, body: Record<string, unknown>) => {
        bodies.push(body);
        return { data: { category: "임대차계약서" } };
      };
      expect(await categorizeDocument("text", "a.pdf", undefined, "ko")).to.equal("임대차계약서");
      await categorizeDocument("text", "a.pdf");
      expect(bodies[0]).to.include({ language: "ko" });
      expect(bodies[1]).not.to.have.property("language");
    });

    it("never lets a usage frame that arrives before __END__ into a generated title, and records its numbers", async () => {
      script = [frame({ prompt_tokens: 300, cached_input_tokens: 0, completion_tokens: 12, pass_count: 1, model: "gpt-4o-mini" }), "Employment: Dismissal", "__END__"];
      const title = await generateTitleViaWs("Title this", { userId: "user-1", consultationId: "c-1" });
      expect(title).to.equal("Employment: Dismissal");
      expect(rows).to.have.length(1);
      expect(rows[0]).to.include({ feature: "title", source: "REPORTED", model: "gpt-4o-mini", inputTokens: 300, outputTokens: 12, userId: "user-1" });
    });

    describe("parseReportedUsage", () => {
      it("reads the contract block", () => {
        expect(parseReportedUsage(block)).to.deep.equal({
          model: "gpt-x", inputTokens: 5000, cachedInputTokens: 3000, outputTokens: 400, passCount: 2,
          routingMode: "AUTO", decisionSource: "race_corrected", byModel: [],
        });
      });

      it("treats missing optional fields as null", () => {
        expect(parseReportedUsage({ prompt_tokens: 10, completion_tokens: 2 })).to.deep.equal({
          model: null, inputTokens: 10, cachedInputTokens: null, outputTokens: 2, passCount: null,
          routingMode: null, decisionSource: null, byModel: [],
        });
      });

      it("reads by_model rows, dropping any that aren't usable", () => {
        const withByModel = {
          prompt_tokens: 5000, completion_tokens: 400, model: "gpt-5.6-luna",
          by_model: [
            { model: "gpt-5.6-luna", prompt_tokens: 3000, completion_tokens: 300, calls: 2, routing_mode: "MANUAL", decision_source: "manual" },
            { model: "deepseek-reasoner", prompt_tokens: 2000, completion_tokens: 100, calls: 1, routing_mode: "MANUAL", decision_source: "tool_override" },
            { garbage: true },
          ],
        };
        expect(parseReportedUsage(withByModel)?.byModel).to.deep.equal([
          { model: "gpt-5.6-luna", inputTokens: 3000, cachedInputTokens: null, outputTokens: 300, calls: 2, longContext: null, videoSeconds: null, routingMode: "MANUAL", decisionSource: "manual" },
          { model: "deepseek-reasoner", inputTokens: 2000, cachedInputTokens: null, outputTokens: 100, calls: 1, longContext: null, videoSeconds: null, routingMode: "MANUAL", decisionSource: "tool_override" },
        ]);
      });

      it("reads routing_mode/decision_source and treats a non-string as absent", () => {
        expect(parseReportedUsage({ prompt_tokens: 10, completion_tokens: 2, routing_mode: "MANUAL", decision_source: "manual" }))
          .to.include({ routingMode: "MANUAL", decisionSource: "manual" });
        expect(parseReportedUsage({ prompt_tokens: 10, completion_tokens: 2, routing_mode: 7, decision_source: "" }))
          .to.include({ routingMode: null, decisionSource: null });
      });

      it("drops a cached count larger than the input rather than recording it", () => {
        expect(parseReportedUsage({ prompt_tokens: 10, completion_tokens: 2, cached_input_tokens: 99 })?.cachedInputTokens).to.equal(null);
      });

      it("returns undefined for anything that is not a usable block", () => {
        for (const bad of [undefined, null, "x", 5, [], {}, { prompt_tokens: 10 }, { prompt_tokens: NaN, completion_tokens: 1 }, { prompt_tokens: -1, completion_tokens: 1 }]) {
          expect(parseReportedUsage(bad), JSON.stringify(bad)).to.equal(undefined);
        }
      });
    });
  });

  describe("recordChatWonderUsage", () => {
    it("takes feature, case and user from the trace run when the caller names none", () => {
      const run = newTraceRun("witnessScoring", "case-9", "user-9");
      recordChatWonderUsage({ trace: run, startedAt: Date.now(), inputChars: 400, outputChars: 40, traceStarts: 2, success: true });
      expect(rows[0]).to.include({ feature: "witnessScoring", caseId: "case-9", userId: "user-9", passCount: 3, inputTokens: 300, outputTokens: 10 });
    });

    it("lets an explicit usage feature win over the trace source", () => {
      const run = newTraceRun("witnessScoring", "case-9", "user-9");
      recordChatWonderUsage({ usage: { feature: "witnessRefresh" }, trace: run, startedAt: Date.now(), inputChars: 4, outputChars: 4, traceStarts: null, success: true });
      expect(rows[0]).to.include({ feature: "witnessRefresh", passCount: null, inputTokens: 1 });
    });

    it("provider follows the reported model, not a hardcoded OPENAI (deepseek-* -> DEEPSEEK)", () => {
      recordChatWonderUsage({
        usage: { feature: "chat" },
        startedAt: Date.now(),
        inputChars: 0,
        outputChars: 0,
        traceStarts: null,
        success: true,
        reported: { model: "deepseek-reasoner", inputTokens: 10, cachedInputTokens: null, outputTokens: 2, passCount: null, routingMode: "MANUAL", decisionSource: "manual", byModel: [] },
      });
      expect(rows[0]).to.include({ provider: "DEEPSEEK", model: "deepseek-reasoner" });
    });

    it("records a call Chat Wonder's Bedrock backup served as BEDROCK, keeping the Bedrock model name and its cost", () => {
      recordChatWonderUsage({
        usage: { feature: "chat" },
        startedAt: Date.now(),
        inputChars: 0,
        outputChars: 0,
        traceStarts: null,
        success: true,
        reported: { model: "bedrock/global.openai.gpt-6.2-astra", inputTokens: 1_000_000, cachedInputTokens: null, outputTokens: 100_000, passCount: null, routingMode: "AUTO", decisionSource: "auto", byModel: [] },
      });
      expect(rows[0]).to.include({ provider: "BEDROCK", model: "bedrock/global.openai.gpt-6.2-astra" });
    });

    it("writes one row per by_model entry, each with its own provider, instead of folding them into the dominant model's row", () => {
      recordChatWonderUsage({
        usage: { feature: "chat", caseId: "case-9" },
        startedAt: Date.now(),
        inputChars: 0,
        outputChars: 0,
        traceStarts: null,
        success: true,
        reported: {
          model: "gpt-5.6-luna", inputTokens: 5000, cachedInputTokens: null, outputTokens: 400, passCount: 3, routingMode: "MANUAL", decisionSource: "manual",
          byModel: [
            { model: "gpt-5.6-luna", inputTokens: 3000, cachedInputTokens: null, outputTokens: 300, calls: 2, routingMode: "MANUAL", decisionSource: "manual" },
            { model: "deepseek-reasoner", inputTokens: 2000, cachedInputTokens: null, outputTokens: 100, calls: 1, routingMode: "MANUAL", decisionSource: "tool_override" },
          ],
        },
      });
      expect(rows).to.have.length(2);
      expect(rows[0]).to.include({ provider: "OPENAI", model: "gpt-5.6-luna", inputTokens: 3000, outputTokens: 300, decisionSource: "manual", passCount: 3, caseId: "case-9" });
      expect(rows[1]).to.include({ provider: "DEEPSEEK", model: "deepseek-reasoner", inputTokens: 2000, outputTokens: 100, decisionSource: "tool_override", caseId: "case-9" });
      // passCount is a whole-turn count; only the dominant model's row carries it.
      expect(rows[1].passCount).to.equal(null);
    });
  });

  describe("providerForModel", () => {
    it("maps any deepseek-* model to DEEPSEEK, case-insensitively", () => {
      expect(providerForModel("deepseek-reasoner")).to.equal("DEEPSEEK");
      expect(providerForModel("deepseek-chat")).to.equal("DEEPSEEK");
      expect(providerForModel("DeepSeek-Chat")).to.equal("DEEPSEEK");
    });

    it("maps a bedrock/ model (Chat Wonder's Bedrock backup) to BEDROCK, case-insensitively", () => {
      expect(providerForModel("bedrock/global.openai.gpt-6.2-astra")).to.equal("BEDROCK");
      expect(providerForModel("bedrock/global.openai.gpt-5.6-luna")).to.equal("BEDROCK");
      expect(providerForModel(" Bedrock/us.openai.gpt-6-sol")).to.equal("BEDROCK");
    });

    it("defaults everything else, including null, to OPENAI", () => {
      expect(providerForModel("gpt-5.6-luna")).to.equal("OPENAI");
      expect(providerForModel(null)).to.equal("OPENAI");
      expect(providerForModel(undefined)).to.equal("OPENAI");
    });
  });
});

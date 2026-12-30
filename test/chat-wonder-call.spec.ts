import { expect } from "chai";
import * as chatWonder from "../src/utils/chatWonder";
import { restPaneTurn, streamPaneTurn } from "../src/utils/chat-wonder-call";
import HttpError from "../src/utils/http-error";

const restore: (() => void)[] = [];
function stub(key: string, value: unknown) {
  const target = chatWonder as unknown as Record<string, unknown>;
  const original = target[key];
  restore.push(() => { target[key] = original; });
  target[key] = value;
}
afterEach(() => { while (restore.length) restore.pop()!(); });

describe("one pane's Chat Wonder turn (streamPaneTurn)", () => {
  it("passes the prompt, grounding, tenant, language and options in the right places", async () => {
    let n = 0;
    stub("getChatWonderSessionId", async () => `s${++n}`);
    const calls: unknown[][] = [];
    stub("streamChatWonderMessage", async (...args: unknown[]) => { calls.push(args); return { content: "ok" }; });
    const grounding = { caseDocumentIds: ["d1"] };
    const out = await streamPaneTurn("P", { grounding, tenantCode: "UK", replyLanguage: "en" }, { skipLegalVerify: true });
    expect(out).to.deep.equal({ content: "ok" });
    expect(calls).to.have.length(1);
    const [session, prompt, , docContext, g, caseId, tenant, signal, onEnd, lang, opts] = calls[0];
    expect([session, prompt, docContext, g, caseId, tenant, signal, onEnd, lang, opts]).to.deep.equal(
      ["s1", "P", undefined, grounding, undefined, "UK", undefined, undefined, "en", { skipLegalVerify: true }]);
  });

  it("retries once on a new session for an error worth retrying", async () => {
    let n = 0;
    stub("getChatWonderSessionId", async () => `s${++n}`);
    const sessions: unknown[] = [];
    stub("streamChatWonderMessage", async (session: string) => {
      sessions.push(session);
      if (sessions.length === 1) throw new HttpError("Chat Wonder unavailable", 503);
      return { content: "second" };
    });
    const retried: unknown[] = [];
    const sleep = setTimeout;
    // Skip beforeChatWonderRetry's 2 s wait.
    (global as unknown as { setTimeout: unknown }).setTimeout = (fn: () => void) => sleep(fn, 0);
    restore.push(() => { (global as unknown as { setTimeout: unknown }).setTimeout = sleep; });
    const out = await streamPaneTurn("P", { onRetry: (err) => retried.push(err) });
    expect(out).to.deep.equal({ content: "second" });
    expect(sessions).to.deep.equal(["s1", "s2"]);
    expect(retried).to.have.length(1);
  });

  it("does not retry an error that a retry can't fix", async () => {
    stub("getChatWonderSessionId", async () => "s1");
    let calls = 0;
    stub("streamChatWonderMessage", async () => { calls += 1; throw Object.assign(new Error("Bad request"), { status: 400 }); });
    let thrown: unknown;
    try { await streamPaneTurn("P"); } catch (err) { thrown = err; }
    expect(calls).to.equal(1);
    expect((thrown as Error).message).to.equal("Bad request");
  });
});

describe("one pane's REST turn (restPaneTurn)", () => {
  it("passes grounding, tenant and options through", async () => {
    stub("getChatWonderSessionId", async () => "s1");
    const calls: unknown[][] = [];
    stub("callChatWonderRest", async (...args: unknown[]) => { calls.push(args); return { response: "r" }; });
    const out = await restPaneTurn("P", { grounding: "g", tenantCode: "PH" }, { skipLegalVerify: true });
    expect(out).to.deep.equal({ response: "r" });
    expect(calls[0]).to.deep.equal(["P", "s1", "g", "PH", { skipLegalVerify: true }]);
  });
});

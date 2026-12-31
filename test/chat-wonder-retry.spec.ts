/** Legal Terminal plan, change 10: a pane's Chat Wonder call is retried only when the failure
 * was the connection, the server, a rate limit or an expired session, after a short wait; and the
 * case strategy's completion retry asks only for the blocks it is missing. */
import { expect } from "chai";
import { describe, it } from "mocha";
import { beforeChatWonderRetry, isRetryableChatWonderError } from "../src/utils/chat-wonder-retry";
import { GenerationCancelledError } from "../src/utils/chatWonder";
import { AiJobTimedOutError } from "../src/utils/ai-generation-lock.utils";
import { runWithAiJobSignal } from "../src/lib/ai-job-abort";
import HttpError from "../src/utils/http-error";
import { missingBlocksReminder, strategyRetryBlocks } from "../src/utils/case-strategy-parse";

const axiosError = (status?: number, code?: string) => Object.assign(new Error("Request failed"), { isAxiosError: true, code, response: status ? { status } : undefined });

describe("isRetryableChatWonderError", () => {
  it("retries connection, server, rate-limit and expired-session failures", () => {
    for (const err of [
      new HttpError("Chat Wonder connection error", 503),
      new HttpError("Chat Wonder closed the stream before completing the reply", 503),
      new HttpError("Too many requests", 429),
      new Error("Unknown session."),
      new Error("Error code: 429 - rate limit reached"),
      new Error("Request timed out."),
      new Error("Error code: 502 Bad Gateway"),
      axiosError(500),
      axiosError(undefined, "ECONNRESET"),
    ]) expect(isRetryableChatWonderError(err), err.message).to.equal(true);
  });

  it("does not retry a refused request, a stop or a reply-handling error", () => {
    for (const err of [
      new HttpError("Bad request", 400),
      new HttpError("Forbidden", 403),
      new GenerationCancelledError(),
      new AiJobTimedOutError(),
      new Error("Chat Wonder could not confirm the selected tier route"),
      new Error("Cannot read properties of undefined (reading 'content')"),
      axiosError(422),
      axiosError(undefined, "ERR_CANCELED"),
    ]) expect(isRetryableChatWonderError(err), err.message).to.equal(false);
  });

  it("does not retry once the AI job was stopped", () => {
    const abort = new AbortController();
    abort.abort(new Error("stopped"));
    runWithAiJobSignal(abort.signal, () => expect(isRetryableChatWonderError(new HttpError("Chat Wonder connection error", 503))).to.equal(false));
  });
});

describe("beforeChatWonderRetry", () => {
  const noWait = { base: 0, rateLimited: 0 };
  it("rethrows a failure not worth retrying", async () => {
    const err = new HttpError("Bad request", 400);
    let thrown: unknown;
    await beforeChatWonderRetry(err, noWait).catch((e) => (thrown = e));
    expect(thrown).to.equal(err);
  });

  it("waits, then lets the retry go ahead", async () => {
    const t = Date.now();
    await beforeChatWonderRetry(new HttpError("Chat Wonder connection error", 503), { base: 30, rateLimited: 1000 });
    expect(Date.now() - t).to.be.within(25, 900);
  });

  it("waits longer after a rate limit", async () => {
    const t = Date.now();
    await beforeChatWonderRetry(new HttpError("Too many requests", 429), { base: 0, rateLimited: 60 });
    expect(Date.now() - t).to.be.at.least(55);
  });
});

describe("case strategy completion retry", () => {
  const item = { label: "Serve notice", sourceLabel: null };
  const date = { title: "Hearing", date: "2026-03-01", documentId: null, pageNumber: null };

  it("asks only for the blocks that need another try", () => {
    expect(strategyRetryBlocks({ strategy: [item], todos: [item], dates: undefined }, 0)).to.deep.equal(["DATES"]);
    expect(strategyRetryBlocks({ strategy: undefined, todos: [item], dates: [date] }, 0)).to.deep.equal(["STRATEGY"]);
    expect(strategyRetryBlocks({ strategy: [], todos: [item], dates: [date] }, 2)).to.deep.equal(["STRATEGY", "DATES"]);
    expect(strategyRetryBlocks({ strategy: [item], todos: undefined, dates: [date] }, 0)).to.deep.equal([]);
  });

  it("names those blocks alone in the reminder", () => {
    const one = missingBlocksReminder(["DATES"]);
    expect(one).to.include("only [DATES]").and.include("language asked for").and.not.include("[STRATEGY]");
    expect(missingBlocksReminder(["STRATEGY"])).to.include("only [STRATEGY]").and.not.include("[DATES]").and.not.include("language");
  });
});

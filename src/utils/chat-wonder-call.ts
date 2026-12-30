import { callChatWonderRest, getChatWonderSessionId, streamChatWonderMessage } from "./chatWonder";
import { beforeChatWonderRetry } from "./chat-wonder-retry";

/**
 * One AI pane's Chat Wonder turn (Legal Terminal plan, change 15): a fresh session, the call, and
 * one more try on a new session when the error is worth retrying (beforeChatWonderRetry). The 16
 * pane services used to repeat this block, each with streamChatWonderMessage's eleven positional
 * arguments; the trace, usage and mode options go through unchanged in `opts`.
 *
 * Kept out of chatWonder.ts on purpose: tests replace that module's exports, and a call from
 * inside the module would not see the replacement.
 */
type StreamArgs = Parameters<typeof streamChatWonderMessage>;
type RestArgs = Parameters<typeof callChatWonderRest>;

export interface PaneTurn {
  grounding?: StreamArgs[4];
  tenantCode?: StreamArgs[6];
  replyLanguage?: StreamArgs[9];
  /** Runs with the first attempt's error before the retry (for a log line or a flag). */
  onRetry?: (err: unknown) => void;
}

export async function streamPaneTurn(prompt: string, turn: PaneTurn = {}, opts?: StreamArgs[10]) {
  const call = (sessionId: string) =>
    streamChatWonderMessage(sessionId, prompt, () => {}, undefined, turn.grounding, undefined, turn.tenantCode, undefined, undefined, turn.replyLanguage, opts);
  const firstSession = await getChatWonderSessionId();
  try {
    return await call(firstSession);
  } catch (err) {
    turn.onRetry?.(err);
    await beforeChatWonderRetry(err);
    return call(await getChatWonderSessionId());
  }
}

export interface RestPaneTurn {
  grounding?: RestArgs[2];
  tenantCode?: RestArgs[3];
  onRetry?: (err: unknown) => void;
}

/** streamPaneTurn for Chat Wonder's REST /chat path (contradictions, outlook). */
export async function restPaneTurn(prompt: string, turn: RestPaneTurn = {}, opts?: RestArgs[4]) {
  const call = (sessionId: string) => callChatWonderRest(prompt, sessionId, turn.grounding, turn.tenantCode, opts);
  const firstSession = await getChatWonderSessionId();
  try {
    return await call(firstSession);
  } catch (err) {
    turn.onRetry?.(err);
    await beforeChatWonderRetry(err);
    return call(await getChatWonderSessionId());
  }
}

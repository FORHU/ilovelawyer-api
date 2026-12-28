import { AsyncLocalStorage } from "async_hooks";

/** The abort signal of the AI job whose work is running below this point, set by
 * AiGenerationLockSvc.finishWith. It fires when the job passes its time limit, so the Chat Wonder
 * calls still running for a job that was already closed as FAILED stop, rather than carrying on
 * in the background and writing their panes after the job ended. */
const storage = new AsyncLocalStorage<AbortSignal>();

export function runWithAiJobSignal<T>(signal: AbortSignal, fn: () => T): T {
  return storage.run(signal, fn);
}

/** The running job's signal, or undefined outside one (a chat turn, a request). */
export function currentAiJobSignal(): AbortSignal | undefined {
  return storage.getStore();
}

/** Throws the signal's reason when the running job was stopped, so a step that was about to start
 * a call doesn't. */
export function throwIfAiJobAborted(): void {
  const signal = storage.getStore();
  if (signal?.aborted) throw signal.reason ?? new Error("The AI job was stopped");
}

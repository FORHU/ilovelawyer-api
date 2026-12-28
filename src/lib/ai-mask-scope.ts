import { AsyncLocalStorage } from "async_hooks";
import type { PersonalNumberType } from "../utils/personal-number-mask";

/**
 * What maskForAi needs to know below an entry point that can't pass it down every call: the
 * tenant, whether the firm has PH ID masking on (OrganizationAiSettings.maskPhIds, default on), and
 * a tally of what was hidden so the entry point can record the counts (AiRedactionCount). A chat
 * turn and chat-wonder's /case-document reads set it; anywhere else maskForAi uses its defaults
 * (PH masking on) and counts nothing.
 */
export interface AiMaskScope {
  tenantCode?: string | null;
  /** false when the firm switched PH ID masking off. Unset reads as on. */
  phIdMasking?: boolean;
  tally?: Map<PersonalNumberType, number>;
  /** Hashes of the numbers already counted in this scope (in memory only), so each counts once. */
  seen?: Set<string>;
}

const storage = new AsyncLocalStorage<AiMaskScope>();

export function getAiMaskScope(): AiMaskScope | undefined {
  return storage.getStore();
}

export function runInAiMaskScope<T>(scope: AiMaskScope, fn: () => T): T {
  const next: AiMaskScope = { ...storage.getStore(), ...scope };
  // A new tally starts its own count of distinct numbers.
  if (scope.tally) next.seen = scope.seen ?? new Set<string>();
  // `{ tally: undefined }` masks without counting (the title prompt, which repeats past turns).
  if ("tally" in scope && !scope.tally) next.seen = undefined;
  return storage.run(next, fn);
}

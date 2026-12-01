import { AsyncLocalStorage } from "node:async_hooks";
import TierModelBudgetSvc, { TierActionInput } from "../services/tier-model-budget.service";
import { getRequestContext } from "./request-context";
import type { TenantCode } from "../types/tenant-code";

type Pin = Awaited<ReturnType<typeof TierModelBudgetSvc.open>>;
interface Action {
  input: TierActionInput;
  pin?: Promise<Pin>;
}
const actions = new AsyncLocalStorage<Action>();

/** Wrap the logical action, including session rotation and all its research passes. */
export async function runLawyerTierAction<T>(input: TierActionInput, work: () => Promise<T>): Promise<T> {
  const action: Action = { input };
  try {
    return await actions.run(action, work);
  } finally {
    const pin = await action.pin?.catch(() => null);
    if (pin) await TierModelBudgetSvc.close(pin.actionId);
  }
}

/** Only the interactive REST/WS transports call this, immediately before dispatch. */
export function resolveLawyerTierPin(site?: TenantCode): Promise<Pin> {
  const action = actions.getStore();
  if (!action) return Promise.resolve(null);
  action.pin ??= TierModelBudgetSvc.open({
    ...action.input,
    tenantCode: action.input.tenantCode ?? site ?? getRequestContext()?.tenantCode() ?? undefined,
  });
  return action.pin;
}

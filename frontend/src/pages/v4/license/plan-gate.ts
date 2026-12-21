import type { V4QueryResult } from "../data/contract";

export const PLAN_LOADING_REASON = "Checking your plan";

export type PlanGate = {
  /** The plan hasn't loaded yet; the action waits with `disabledReason` instead of guessing. */
  isLoading: boolean;
  /** The plan loaded without the feature; offer the upgrade instead of the action. */
  isMissing: boolean;
  disabledReason?: string;
};

/**
 * Whether the org's plan lets the viewer start an action. Only a loaded plan without the feature counts as missing: the
 * server checks the plan on every action, so a plan that failed to load lets the server decide rather than telling a
 * paying customer to upgrade.
 */
export const planGate = <TPlan>(
  { data, error }: Pick<V4QueryResult<TPlan>, "data" | "error">,
  feature: keyof TPlan
): PlanGate => {
  if (data) return { isLoading: false, isMissing: !data[feature], disabledReason: undefined };
  const isLoading = !error;
  return {
    isLoading,
    isMissing: false,
    disabledReason: isLoading ? PLAN_LOADING_REASON : undefined
  };
};

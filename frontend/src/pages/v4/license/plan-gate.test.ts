import { describe, expect, it } from "vitest";

import { PLAN_LOADING_REASON, planGate } from "./plan-gate";

type Plan = { pkiDiscovery?: boolean };

describe("planGate", () => {
  it("waits without offering an upgrade while the plan loads", () => {
    expect(planGate<Plan>({ data: undefined, error: null }, "pkiDiscovery")).toEqual({
      isLoading: true,
      isMissing: false,
      disabledReason: PLAN_LOADING_REASON
    });
  });

  it("lets the server decide when the plan failed to load", () => {
    expect(planGate<Plan>({ data: undefined, error: new Error("down") }, "pkiDiscovery")).toEqual({
      isLoading: false,
      isMissing: false,
      disabledReason: undefined
    });
  });

  it("offers the upgrade only when a loaded plan lacks the feature", () => {
    expect(planGate<Plan>({ data: { pkiDiscovery: false }, error: null }, "pkiDiscovery")).toEqual({
      isLoading: false,
      isMissing: true,
      disabledReason: undefined
    });
    expect(planGate<Plan>({ data: {}, error: null }, "pkiDiscovery").isMissing).toBe(true);
  });

  it("allows the action when the loaded plan has the feature", () => {
    expect(planGate<Plan>({ data: { pkiDiscovery: true }, error: null }, "pkiDiscovery")).toEqual({
      isLoading: false,
      isMissing: false,
      disabledReason: undefined
    });
  });

  it("judges a plan whose refetch failed on the plan it already has", () => {
    const error = new Error("refetch failed");
    expect(planGate<Plan>({ data: { pkiDiscovery: false }, error }, "pkiDiscovery").isMissing).toBe(
      true
    );
    expect(planGate<Plan>({ data: { pkiDiscovery: true }, error }, "pkiDiscovery").isMissing).toBe(
      false
    );
  });
});

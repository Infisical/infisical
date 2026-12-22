import { describe, expect, test } from "vitest";

import { mcpCallSlotsFactory } from "./call-slots";
import { MCP_LIMITS } from "./limits";

const keyStore = { claimSortedSetSlot: async () => true, releaseSortedSetSlot: async () => 1 } as never;

// Holds `count` of an org's pod slots until `release` is called.
const hold = (runInPodSlot: ReturnType<typeof mcpCallSlotsFactory>["runInPodSlot"], org: string, count: number) => {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held = Array.from({ length: count }, () => runInPodSlot(org, () => released));
  return { release, held };
};

describe("a pod's call slots", () => {
  test("where tenants share pods, one org gets only its share and another org still gets in", async () => {
    const { runInPodSlot } = mcpCallSlotsFactory(keyStore, { enforce: true });
    const acme = hold(runInPodSlot, "acme", MCP_LIMITS.orgPodCallSlots);

    expect(await runInPodSlot("acme", async () => "over")).toBeNull();
    expect(await runInPodSlot("globex", async () => "in")).toEqual({ value: "in" });

    acme.release();
    await Promise.all(acme.held);
  });

  test("where they don't, one org may use every slot on the pod", async () => {
    const { runInPodSlot } = mcpCallSlotsFactory(keyStore, { enforce: false });
    const acme = hold(runInPodSlot, "acme", MCP_LIMITS.podCallSlots - 1);

    expect(await runInPodSlot("acme", async () => "last")).toEqual({ value: "last" });

    acme.release();
    await Promise.all(acme.held);
  });
});

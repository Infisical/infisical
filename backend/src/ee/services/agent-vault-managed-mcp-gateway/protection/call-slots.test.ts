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

describe("one sign-in's tool listings", () => {
  const limitedKeyStore = () => {
    const sets = new Map<string, Set<string>>();
    return {
      claimSortedSetSlot: async (key: string, member: string, limit: number) => {
        const set = sets.get(key) ?? new Set<string>();
        sets.set(key, set);
        if (!set.has(member) && set.size >= limit) return false;
        set.add(member);
        return true;
      },
      releaseSortedSetSlot: async (key: string, member: string) => {
        sets.get(key)?.delete(member);
        return 1;
      }
    } as never;
  };

  test.each([true, false])("stop at the sign-in's cap on every instance (tenant limits: %s)", async (enforce) => {
    const { claimListing } = mcpCallSlotsFactory(limitedKeyStore(), { enforce });
    const held = await Promise.all(
      Array.from({ length: MCP_LIMITS.signInListingSlots }, () => claimListing("acme", "sign-in-1"))
    );
    expect(held.every((slot) => typeof slot === "object")).toBe(true);
    expect(await claimListing("acme", "sign-in-1")).toBe("sign-in-full");
    expect(typeof (await claimListing("acme", "sign-in-2"))).toBe("object");

    (held[0] as { release: () => void }).release();
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(typeof (await claimListing("acme", "sign-in-1"))).toBe("object");
  });

  test("ask only a few servers at once between them, and the rest wait their turn", async () => {
    const { runInListingShare } = mcpCallSlotsFactory(limitedKeyStore(), { enforce: false });
    let running = 0;
    let most = 0;
    const ask = async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      running -= 1;
      return "listed";
    };
    const asked = await Promise.all(Array.from({ length: 32 }, () => runInListingShare("sign-in-1", ask)));
    expect(most).toBe(MCP_LIMITS.signInListingUpstreamSlots);
    expect(asked.every((result) => result?.value === "listed")).toBe(true);
  });
});

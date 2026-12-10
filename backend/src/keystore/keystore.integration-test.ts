import { setupRedis } from "@app/domains/lib/testing/integration";

import { TKeyStoreFactory } from "./keystore";

describe("sorted-set slots on Redis", () => {
  const redis = setupRedis();
  // newKeyStore builds a full keyStoreFactory and only narrows the type to what domains use.
  const newKeyStore = async () => (await redis.newKeyStore()) as TKeyStoreFactory;

  afterEach(() => {
    vi.useRealTimers();
  });

  test("lets exactly `limit` of many concurrent claims through", async () => {
    const keyStore = await newKeyStore();

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => keyStore.claimSortedSetSlot("slots", `m-${i}`, 5, 60))
    );

    expect(results.filter(Boolean)).toHaveLength(5);
    expect(await keyStore.sortedSetMembersPrimary("slots")).toHaveLength(5);
  });

  test("expires the whole set after the slot expiry", async () => {
    const keyStore = await newKeyStore();

    await keyStore.claimSortedSetSlot("slots", "a", 1, 60);

    const ttl = await keyStore.ttl("slots");
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  });

  test("renews a held slot when the set is full and refuses newcomers", async () => {
    const keyStore = await newKeyStore();
    await keyStore.claimSortedSetSlot("slots", "a", 1, 60);

    expect(await keyStore.claimSortedSetSlot("slots", "a", 1, 60)).toBe(true);
    expect(await keyStore.claimSortedSetSlot("slots", "b", 1, 60)).toBe(false);
  });

  test("prunes a slot its holder stopped renewing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const keyStore = await newKeyStore();
    await keyStore.claimSortedSetSlot("slots", "a", 1, 60);

    vi.setSystemTime(Date.now() + 61 * 1000);

    expect(await keyStore.claimSortedSetSlot("slots", "b", 1, 60)).toBe(true);
    expect(await keyStore.sortedSetMembersPrimary("slots")).toEqual(["b"]);
  });

  test("takes back a released slot only while one is free", async () => {
    const keyStore = await newKeyStore();
    await keyStore.claimSortedSetSlot("slots", "a", 1, 60);
    await keyStore.releaseSortedSetSlot("slots", "a");

    expect(await keyStore.claimSortedSetSlot("slots", "a", 1, 60)).toBe(true);
    await keyStore.releaseSortedSetSlot("slots", "a");
    await keyStore.claimSortedSetSlot("slots", "b", 1, 60);
    expect(await keyStore.claimSortedSetSlot("slots", "a", 1, 60)).toBe(false);
  });
});

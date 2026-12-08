import { inMemoryKeyStore } from "./memory";

describe("claimLeastLoaded", () => {
  test("rejects a mismatched base-occupancy list rather than reading the ttl as a count", async () => {
    const keyStore = inMemoryKeyStore();
    await expect(keyStore.claimLeastLoaded(["a", "b"], [0], 60)).rejects.toThrow(
      "baseOccupancies must have one entry per key"
    );
  });

  test("claims the lowest total and counts existing reservations", async () => {
    const keyStore = inMemoryKeyStore();
    expect(await keyStore.claimLeastLoaded(["a", "b"], [5, 1], 60)).toBe(2);
    expect(await keyStore.claimLeastLoaded(["a", "b"], [5, 1], 60)).toBe(2);
    expect(await keyStore.claimLeastLoaded(["a", "b"], [5, 1], 60)).toBe(2);
    expect(await keyStore.claimLeastLoaded(["a", "b"], [5, 1], 60)).toBe(2);
    // b has now taken 4, so 1 + 4 ties a's 5 and the strict comparison leaves a first
    expect(await keyStore.claimLeastLoaded(["a", "b"], [5, 1], 60)).toBe(1);
  });

  test("returns 0 for no candidates", async () => {
    expect(await inMemoryKeyStore().claimLeastLoaded([], [], 60)).toBe(0);
  });
});

describe("incrementByWithFixedExpiry", () => {
  test("adds to the running total", async () => {
    const keyStore = inMemoryKeyStore();
    expect(await keyStore.incrementByWithFixedExpiry("budget", 3, 60)).toBe(3);
    expect(await keyStore.incrementByWithFixedExpiry("budget", 100, 60)).toBe(103);
  });
});

describe("sorted-set slots", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("claims slots until the limit and refuses the next", async () => {
    const keyStore = inMemoryKeyStore();
    expect(await keyStore.claimSortedSetSlot("slots", "a", 2, 60)).toBe(true);
    expect(await keyStore.claimSortedSetSlot("slots", "b", 2, 60)).toBe(true);
    expect(await keyStore.claimSortedSetSlot("slots", "c", 2, 60)).toBe(false);
  });

  test("frees a slot on release", async () => {
    const keyStore = inMemoryKeyStore();
    await keyStore.claimSortedSetSlot("slots", "a", 1, 60);
    await keyStore.releaseSortedSetSlot("slots", "a");
    expect(await keyStore.claimSortedSetSlot("slots", "b", 1, 60)).toBe(true);
  });

  test("frees a slot whose holder stopped refreshing it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const keyStore = inMemoryKeyStore();
    await keyStore.claimSortedSetSlot("slots", "a", 1, 60);
    vi.setSystemTime(Date.now() + 61 * 1000);
    expect(await keyStore.claimSortedSetSlot("slots", "b", 1, 60)).toBe(true);
  });

  test("keeps a refreshed slot past its first expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const keyStore = inMemoryKeyStore();
    await keyStore.claimSortedSetSlot("slots", "a", 1, 60);
    vi.setSystemTime(Date.now() + 50 * 1000);
    await keyStore.refreshSortedSetSlot("slots", "a", 60);
    vi.setSystemTime(Date.now() + 50 * 1000);
    expect(await keyStore.claimSortedSetSlot("slots", "b", 1, 60)).toBe(false);
  });

  test("does not bring back a released slot on refresh", async () => {
    const keyStore = inMemoryKeyStore();
    await keyStore.claimSortedSetSlot("slots", "a", 1, 60);
    await keyStore.releaseSortedSetSlot("slots", "a");
    await keyStore.refreshSortedSetSlot("slots", "a", 60);
    expect(await keyStore.claimSortedSetSlot("slots", "b", 1, 60)).toBe(true);
  });
});

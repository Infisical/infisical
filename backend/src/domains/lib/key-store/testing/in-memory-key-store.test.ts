import { InMemoryKeyStore } from "./in-memory-key-store";

const clock = () => {
  let now = 1_000_000;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    }
  };
};

describe("InMemoryKeyStore", () => {
  test("should return a value before its TTL and null after", async () => {
    // Setup
    const time = clock();
    const store = new InMemoryKeyStore(time.now);
    await store.setItemWithExpiry("k", 10, "v");

    // Action
    const before = await store.getItem("k");
    time.advance(10_000);
    const after = await store.getItem("k");

    // Assert
    expect(before).toBe("v");
    expect(after).toBeNull();
  });

  test("should refuse an NX set while the key exists and accept it after expiry", async () => {
    // Setup
    const time = clock();
    const store = new InMemoryKeyStore(time.now);
    await store.setItemWithExpiryNX("lock", 5, "first");

    // Action
    const refused = await store.setItemWithExpiryNX("lock", 5, "second");
    time.advance(5_000);
    const accepted = await store.setItemWithExpiryNX("lock", 5, "third");

    // Assert
    expect(refused).toBeNull();
    expect(accepted).toBe("OK");
    expect(await store.getItem("lock")).toBe("third");
  });

  test("should return MGET values in key order, with null for missing keys", async () => {
    // Setup
    const store = new InMemoryKeyStore();
    await store.setItemWithExpiry("b", 60, "2");
    await store.setItemWithExpiry("a", 60, "1");

    // Action
    const values = await store.getItems(["a", "missing", "b"]);

    // Assert
    expect(values).toEqual(["1", null, "2"]);
  });

  test("should forget a deleted key", async () => {
    // Setup
    const store = new InMemoryKeyStore();
    await store.setItemWithExpiry("k", 60, "v");

    // Action
    const deleted = await store.deleteItem("k");

    // Assert
    expect(deleted).toBe(1);
    expect(await store.getItem("k")).toBeNull();
  });
  test("should keep a key's TTL across INCRBY and report -1 for a counter that never got one", async () => {
    // Setup
    const time = clock();
    const store = new InMemoryKeyStore(time.now);
    await store.setItemWithExpiry("timed", 30, 1);

    // Action
    const timed = await store.incrementBy("timed", 2);
    const plain = await store.incrementBy("plain", 5);

    // Assert
    expect(timed).toBe(3);
    expect(await store.ttl("timed")).toBe(30);
    expect(plain).toBe(5);
    expect(await store.ttl("plain")).toBe(-1);
    expect(await store.ttl("missing")).toBe(-2);
  });

  test("should admit up to the limit, refresh the TTL on each admit and refuse past it", async () => {
    // Setup
    const time = clock();
    const store = new InMemoryKeyStore(time.now);
    await store.incrementByAndRefreshExpiryIfUnderLimit("k", 2, 10);
    time.advance(5_000);

    // Action
    const second = await store.incrementByAndRefreshExpiryIfUnderLimit("k", 2, 10);
    const refused = await store.incrementByAndRefreshExpiryIfUnderLimit("k", 2, 10);

    // Assert
    expect(second).toBe(2);
    expect(refused).toBe(-1);
    expect(await store.ttl("k")).toBe(10);
  });

  test("should add within the limit without moving the expiry set by the first write", async () => {
    // Setup
    const time = clock();
    const store = new InMemoryKeyStore(time.now);
    await store.incrementByIfUnderLimitWithFixedExpiry("k", 3, 5, 10);
    time.advance(4_000);

    // Action
    const added = await store.incrementByIfUnderLimitWithFixedExpiry("k", 2, 5, 10);
    const refused = await store.incrementByIfUnderLimitWithFixedExpiry("k", 1, 5, 10);

    // Assert
    expect(added).toBe(5);
    expect(refused).toBe(-1);
    expect(await store.ttl("k")).toBe(6);
  });

  test("should report a member as new only the first time until the key expires", async () => {
    // Setup
    const time = clock();
    const store = new InMemoryKeyStore(time.now);

    // Action
    const first = await store.probeDistinctMember("k", "a", 10);
    const repeat = await store.probeDistinctMember("k", "a", 10);
    time.advance(10_000);
    const afterExpiry = await store.probeDistinctMember("k", "a", 10);

    // Assert
    expect([first, repeat, afterExpiry]).toEqual([true, false, true]);
  });

  test("should delete only the listed keys that exist and count them", async () => {
    // Setup
    const store = new InMemoryKeyStore();
    await store.setItemWithExpiry("a", 60, "1");
    await store.setItemWithExpiry("b", 60, "2");

    // Action
    const deleted = await store.deleteItemsByKeyIn(["a", "missing"]);

    // Assert
    expect(deleted).toBe(1);
    expect(await store.getItemPrimary("a")).toBeNull();
    expect(await store.getItemPrimary("b")).toBe("2");
  });
});

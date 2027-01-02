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

  test("should leave a missing key missing on decrementIfExists and keep counting below zero", async () => {
    // Setup
    const store = new InMemoryKeyStore();
    await store.setItemWithExpiry("uses", 60, 1);

    // Action
    const missing = await store.decrementIfExists("absent");
    const first = await store.decrementIfExists("uses");
    const second = await store.decrementIfExists("uses");

    // Assert
    expect([missing, first, second]).toEqual([null, 0, -1]);
    expect(await store.getItem("absent")).toBeNull();
    expect(await store.ttl("uses")).toBe(60);
  });

  test("should seed a missing key above the seed and increment an existing one by one", async () => {
    // Setup
    const time = clock();
    const store = new InMemoryKeyStore(time.now);

    // Action
    const seeded = await store.incrementSeededWithExpiry("v", 5_000, 10);
    const bumped = await store.incrementSeededWithExpiry("v", 9_999, 10);
    time.advance(10_000);
    const reseeded = await store.incrementSeededWithExpiry("v", 7_000, 10);

    // Assert
    expect([seeded, bumped, reseeded]).toEqual([5_001, 5_002, 7_001]);
  });

  test("should index only flagged members and prune members whose deadline has passed", async () => {
    // Setup
    const time = clock();
    const store = new InMemoryKeyStore(time.now);
    await store.setIndexedItemWithExpiry({
      indexKey: "idx",
      member: "a",
      itemKey: "item-a",
      value: "1",
      expiryInSeconds: 5,
      indexed: true
    });
    await store.setIndexedItemWithExpiry({
      indexKey: "idx",
      member: "b",
      itemKey: "item-b",
      value: "2",
      expiryInSeconds: 60,
      indexed: false
    });

    // Action
    const before = await store.sortedSetRangeByScore("idx", time.now(), "+inf");
    time.advance(5_000);
    await store.setIndexedItemWithExpiry({
      indexKey: "idx",
      member: "c",
      itemKey: "item-c",
      value: "3",
      expiryInSeconds: 60,
      indexed: true
    });
    const after = await store.sortedSetMembersPrimary("idx");

    // Assert
    expect(before).toEqual(["a"]);
    expect(after).toEqual(["c"]);
    expect(await store.getItem("item-b")).toBe("2");
  });

  test("should delete indexed members and their items and drop the empty index", async () => {
    // Setup
    const store = new InMemoryKeyStore();
    await store.setIndexedItemWithExpiry({
      indexKey: "idx",
      member: "a",
      itemKey: "item-a",
      value: "1",
      expiryInSeconds: 60,
      indexed: true
    });

    // Action
    await store.deleteIndexedItems({ indexKey: "idx", members: ["a"], itemKeys: ["item-a"] });

    // Assert
    expect(await store.sortedSetMembersPrimary("idx")).toEqual([]);
    expect(await store.getItem("item-a")).toBeNull();
    expect(await store.getItem("idx")).toBeNull();
  });

  test("should range sorted set members by inclusive score bounds", async () => {
    // Setup
    const time = clock();
    const store = new InMemoryKeyStore(time.now);
    await store.setIndexedItemWithExpiry({
      indexKey: "idx",
      member: "late",
      itemKey: "i1",
      value: "1",
      expiryInSeconds: 30,
      indexed: true
    });
    await store.setIndexedItemWithExpiry({
      indexKey: "idx",
      member: "early",
      itemKey: "i2",
      value: "1",
      expiryInSeconds: 10,
      indexed: true
    });

    // Action
    const all = await store.sortedSetRangeByScore("idx", "-inf", "+inf");
    const upToEarly = await store.sortedSetRangeByScore("idx", "-inf", time.now() + 10_000);

    // Assert
    expect(all).toEqual(["early", "late"]);
    expect(upToEarly).toEqual(["early"]);
  });

  test("should give entries added in the same millisecond increasing stream ids", async () => {
    // Setup
    const store = new InMemoryKeyStore(clock().now);

    // Action
    const ids = [await store.streamAdd("s", "*", { data: "a" }), await store.streamAdd("s", "*", { data: "b" })];

    // Assert
    expect(ids).toEqual(["1000000-0", "1000000-1"]);
  });

  test("should page through a stream with an exclusive start and a count", async () => {
    // Setup
    const store = new InMemoryKeyStore(clock().now);
    const first = await store.streamAdd("s", "*", { data: "a" });
    await store.streamAdd("s", "*", { data: "b" });
    await store.streamAdd("s", "*", { data: "c" });

    // Action
    const page = await store.streamRange("s", `(${first}`, "+", 1);

    // Assert
    expect(page.map(([, fields]) => fields)).toEqual([["data", "b"]]);
  });

  test("should trim stream entries older than an id and keep the id itself", async () => {
    // Setup
    const time = clock();
    const store = new InMemoryKeyStore(time.now);
    await store.streamAdd("s", "*", { data: "old" });
    time.advance(1_000);
    await store.streamAdd("s", "*", { data: "new" });

    // Action
    const trimmed = await store.streamTrim("s", `${time.now()}-0`);

    // Assert
    expect(trimmed).toBe(1);
    expect(await store.streamLength("s")).toBe(1);
  });

  test("should drop a stream once its expiry passes and keep one whose expiry was refreshed", async () => {
    // Setup
    const time = clock();
    const store = new InMemoryKeyStore(time.now);
    await store.streamAdd("expired", "*", { data: "a" }, 100, 10);
    await store.streamAdd("refreshed", "*", { data: "a" }, 100, 10);

    // Action
    time.advance(5_000);
    await store.setExpiry("refreshed", 10);
    time.advance(5_000);

    // Assert
    expect(await store.streamLength("expired")).toBe(0);
    expect(await store.streamLength("refreshed")).toBe(1);
  });

  test("should report a missing key when setting its expiry", async () => {
    // Setup
    const store = new InMemoryKeyStore();

    // Action
    const result = await store.setExpiry("missing", 10);

    // Assert
    expect(result).toBe(0);
  });
});

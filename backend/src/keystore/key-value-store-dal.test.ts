import ms from "ms";

import { EXPIRED_KEY_PRUNE_GRACE_MS, freshKeyValueStoreInteger } from "./key-value-store-dal";

const MAX_SECRET_LIST_CACHE_TTL_MS = (10 * 60 + 2 * 60) * 1000;
const SECRET_DAL_VERSION_TTL_MS = ms("15m");

describe("freshKeyValueStoreInteger", () => {
  test("should not restart at the version a previous generation used", () => {
    expect(freshKeyValueStoreInteger(1_700_000_000_000)).not.toBe(1);
    expect(freshKeyValueStoreInteger(1_700_000_000_000)).toBe(1_700_000_000_000);
  });

  test("should produce a later value after the version row TTL and prune grace", () => {
    const firstWriteAt = 1_700_000_000_000;
    const firstVersion = freshKeyValueStoreInteger(firstWriteAt);
    const recreateAt = firstWriteAt + SECRET_DAL_VERSION_TTL_MS + EXPIRED_KEY_PRUNE_GRACE_MS;

    expect(freshKeyValueStoreInteger(recreateAt)).toBeGreaterThan(firstVersion);
    expect(freshKeyValueStoreInteger(recreateAt)).not.toBe(firstVersion);
  });
});

describe("EXPIRED_KEY_PRUNE_GRACE_MS", () => {
  test("should outlive a secret list cache entry after its version row expires", () => {
    expect(EXPIRED_KEY_PRUNE_GRACE_MS).toBeGreaterThan(MAX_SECRET_LIST_CACHE_TTL_MS);
    expect(EXPIRED_KEY_PRUNE_GRACE_MS).toBeGreaterThan(SECRET_DAL_VERSION_TTL_MS);
  });
});

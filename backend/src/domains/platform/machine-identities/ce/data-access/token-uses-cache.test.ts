import { randomUUID } from "node:crypto";

import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { KeyStorePrefixes } from "@app/keystore/keystore";

import { TokenUsesCache } from "./token-uses-cache";

const arrange = () => {
  const keyStore = new InMemoryKeyStore();
  const selector = { identityId: randomUUID(), tokenId: randomUUID() };
  return {
    keyStore,
    selector,
    cache: new TokenUsesCache(keyStore),
    key: KeyStorePrefixes.IdentityTokenUsesRemaining(selector.identityId, selector.tokenId)
  };
};

describe("TokenUsesCache.setRemaining", () => {
  test("should write the counter under the legacy key and TTL", async () => {
    // Setup
    const { keyStore, selector, cache, key } = arrange();

    // Action
    await cache.setRemaining({ ...selector, usesRemaining: 3, ttlSeconds: 90 });

    // Assert
    expect(await keyStore.getItem(key)).toBe("3");
    expect(await keyStore.ttl(key)).toBe(90);
  });
});

describe("TokenUsesCache.findRemaining", () => {
  test("should parse the counter and treat a missing or unparseable one as none", async () => {
    // Setup
    const { keyStore, selector, cache, key } = arrange();
    const other = { identityId: selector.identityId, tokenId: randomUUID() };
    await keyStore.setItemWithExpiry(key, 60, "2");
    await keyStore.setItemWithExpiry(
      KeyStorePrefixes.IdentityTokenUsesRemaining(other.identityId, other.tokenId),
      60,
      "x"
    );

    // Action
    const found = await Promise.all([
      cache.findRemaining(selector),
      cache.findRemaining(other),
      cache.findRemaining({ identityId: selector.identityId, tokenId: randomUUID() })
    ]);

    // Assert
    expect(found).toEqual([2, null, null]);
  });
});

describe("TokenUsesCache.decrement", () => {
  test("should decrement past zero and answer null once the counter is gone", async () => {
    // Setup
    const { selector, cache } = arrange();
    await cache.setRemaining({ ...selector, usesRemaining: 1, ttlSeconds: 60 });

    // Action
    const results = [
      await cache.decrement(selector),
      await cache.decrement(selector),
      await cache.decrement({ ...selector, tokenId: randomUUID() })
    ];

    // Assert
    expect(results).toEqual([0, -1, null]);
  });
});

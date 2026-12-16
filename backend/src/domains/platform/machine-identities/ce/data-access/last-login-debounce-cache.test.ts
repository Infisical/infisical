import { randomUUID } from "node:crypto";

import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { KeyStorePrefixes } from "@app/keystore/keystore";

import { LastLoginDebounceCache } from "./last-login-debounce-cache";

describe("LastLoginDebounceCache.claim", () => {
  test("should grant the first claim in the window under the legacy key and TTL", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const identityId = randomUUID();
    const cache = new LastLoginDebounceCache(keyStore);

    // Action
    const claims = [await cache.claim(identityId), await cache.claim(identityId), await cache.claim(randomUUID())];

    // Assert
    expect(claims).toEqual([true, false, true]);
    expect(await keyStore.getItem(KeyStorePrefixes.IdentityLastLoginDebounce(identityId))).toBe("1");
    expect(await keyStore.ttl(KeyStorePrefixes.IdentityLastLoginDebounce(identityId))).toBe(10);
  });
});

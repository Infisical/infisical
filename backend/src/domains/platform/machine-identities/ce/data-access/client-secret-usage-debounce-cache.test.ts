import { randomUUID } from "node:crypto";

import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { KeyStorePrefixes } from "@app/keystore/keystore";

import { ClientSecretUsageDebounceCache } from "./client-secret-usage-debounce-cache";

describe("ClientSecretUsageDebounceCache.claim", () => {
  test("should grant the first claim in the window under the legacy key and TTL", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const clientSecretId = randomUUID();
    const cache = new ClientSecretUsageDebounceCache(keyStore);

    // Action
    const claims = [
      await cache.claim(clientSecretId),
      await cache.claim(clientSecretId),
      await cache.claim(randomUUID())
    ];

    // Assert
    expect(claims).toEqual([true, false, true]);
    expect(await keyStore.getItem(KeyStorePrefixes.IdentityUaClientSecretUsageDebounce(clientSecretId))).toBe("1");
    expect(await keyStore.ttl(KeyStorePrefixes.IdentityUaClientSecretUsageDebounce(clientSecretId))).toBe(10);
  });
});

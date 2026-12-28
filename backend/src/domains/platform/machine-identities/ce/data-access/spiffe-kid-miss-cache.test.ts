import { randomUUID } from "node:crypto";

import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { KeyStorePrefixes } from "@app/keystore/keystore";

import { SpiffeKidMissCache } from "./spiffe-kid-miss-cache";

vi.mock("@app/lib/logger", () => ({ logger: { warn: vi.fn() } }));

describe("SpiffeKidMissCache.claimRefresh", () => {
  test("should grant the first claim in the cooldown under the legacy key and TTL", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const configId = randomUUID();
    const cache = new SpiffeKidMissCache(keyStore);

    // Action
    const claims = [
      await cache.claimRefresh(configId),
      await cache.claimRefresh(configId),
      await cache.claimRefresh(randomUUID())
    ];

    // Assert
    expect(claims).toEqual([true, false, true]);
    expect(await keyStore.getItem(KeyStorePrefixes.SpiffeKidMissRefresh(configId))).toBe("1");
    expect(await keyStore.ttl(KeyStorePrefixes.SpiffeKidMissRefresh(configId))).toBe(30);
  });

  test("should skip the refresh when the keystore is unavailable", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    vi.spyOn(keyStore, "setItemWithExpiryNX").mockRejectedValue(new Error("Connection is closed."));
    const cache = new SpiffeKidMissCache(keyStore);

    // Action
    const claimed = await cache.claimRefresh(randomUUID());

    // Assert
    expect(claimed).toBe(false);
  });
});

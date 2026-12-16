import { randomUUID } from "node:crypto";

import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";
import { extractIPDetails } from "@app/lib/ip";

import { TrustedIpCache } from "./trusted-ip-cache";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const arrange = () => {
  const keyStore = new InMemoryKeyStore();
  const selector = { identityId: randomUUID(), authMethod: "aws-auth" };
  return {
    keyStore,
    selector,
    cache: new TrustedIpCache(keyStore, 5),
    key: KeyStorePrefixes.IdentityTrustedIps(selector.identityId, selector.authMethod)
  };
};

describe("TrustedIpCache.getOrLoad", () => {
  test("should load once and serve the legacy payload under the legacy key and TTL", async () => {
    // Setup
    const { keyStore, selector, cache, key } = arrange();
    const trustedIps = [extractIPDetails("10.0.0.0/8")];
    const load = vi.fn(async () => trustedIps);

    // Action
    const first = await cache.getOrLoad(selector, load);
    const second = await cache.getOrLoad(selector, load);

    // Assert
    expect([first, second]).toEqual([trustedIps, trustedIps]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(JSON.parse((await keyStore.getItem(key)) as string)).toEqual({ accessTokenTrustedIps: trustedIps });
    expect(KeyStoreTtls.IdentityTrustedIpsInSeconds).toBe(300);
    expect(await keyStore.ttl(key)).toBe(300);
  });

  test("should read an entry the previous release wrote, including an empty one", async () => {
    // Setup
    const { keyStore, selector, cache, key } = arrange();
    await keyStore.setItemWithExpiry(key, 300, JSON.stringify({ accessTokenTrustedIps: null }));
    const load = vi.fn(async () => [extractIPDetails("10.0.0.1")]);

    // Action
    const found = await cache.getOrLoad(selector, load);

    // Assert
    expect(found).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });
});

describe("TrustedIpCache.invalidate", () => {
  test("should delete the entry now and again after the delay", async () => {
    // Setup
    const { keyStore, selector, cache, key } = arrange();
    await keyStore.setItemWithExpiry(key, 300, JSON.stringify({ accessTokenTrustedIps: null }));

    // Action
    await cache.invalidate(selector);
    const afterDelete = await keyStore.getItem(key);
    await keyStore.setItemWithExpiry(key, 300, JSON.stringify({ accessTokenTrustedIps: [] }));
    await new Promise((resolve) => {
      setTimeout(resolve, 30);
    });

    // Assert
    expect(afterDelete).toBeNull();
    expect(await keyStore.getItem(key)).toBeNull();
  });
});

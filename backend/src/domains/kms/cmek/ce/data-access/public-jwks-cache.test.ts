import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { logger } from "@app/lib/logger";

import { TPublicJwks } from "../services/dependencies";
import { PublicJwksCache } from "./public-jwks-cache";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

// Written out here, not imported: pods of the previous release share these entries during a deploy.
const LEGACY_KEY = "cmek-public-jwks:key-1";
const LEGACY_TTL_SECONDS = 60;

const jwks: TPublicJwks = {
  keys: [{ kty: "OKP", use: "sig", kid: "key-1:v1", alg: "EdDSA", crv: "Ed25519", x: "abc" }]
};

const setup = () => {
  const clock = { now: Date.now() };
  const keyStore = new InMemoryKeyStore(() => clock.now);
  return { clock, keyStore, cache: new PublicJwksCache(keyStore) };
};

describe("PublicJwksCache", () => {
  test("should miss for a key it doesn't hold and hit for one it does", async () => {
    // Setup
    const { cache } = setup();
    await cache.set("key-1", jwks);

    // Action
    const [hit, miss] = [await cache.get("key-1"), await cache.get("key-2")];

    // Assert
    expect(hit).toEqual(jwks);
    expect(miss).toBeNull();
  });

  test("should write the entry the previous release reads, under the same TTL", async () => {
    // Setup
    const { cache, clock, keyStore } = setup();

    // Action
    await cache.set("key-1", jwks);

    // Assert
    expect(await keyStore.getItem(LEGACY_KEY)).toBe(JSON.stringify(jwks));
    expect(await keyStore.ttl(LEGACY_KEY)).toBe(LEGACY_TTL_SECONDS);
    clock.now += LEGACY_TTL_SECONDS * 1000;
    expect(await cache.get("key-1")).toBeNull();
  });

  test("should read an entry the previous release wrote", async () => {
    // Setup
    const { cache, keyStore } = setup();
    await keyStore.setItemWithExpiry(LEGACY_KEY, LEGACY_TTL_SECONDS, JSON.stringify(jwks));

    // Action
    const cached = await cache.get("key-1");

    // Assert
    expect(cached).toEqual(jwks);
  });

  test("should forget only the cleared key", async () => {
    // Setup
    const { cache } = setup();
    await cache.set("key-1", jwks);
    await cache.set("key-2", jwks);

    // Action
    await cache.clear("key-1");

    // Assert
    expect(await cache.get("key-1")).toBeNull();
    expect(await cache.get("key-2")).toEqual(jwks);
  });

  test("should log a failed clear instead of throwing", async () => {
    // Setup
    const { cache, keyStore } = setup();
    const failure = new Error("redis down");
    keyStore.deleteItem = async () => {
      throw failure;
    };

    // Action
    const cleared = cache.clear("key-1");

    // Assert
    await expect(cleared).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      failure,
      "Failed to clear the cached public JWKS for KMS key [keyId=key-1]"
    );
  });
});

/* eslint-disable no-await-in-loop */
import { describe, expect, test } from "vitest";

import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { KeyStorePrefixes } from "@app/keystore/keystore";

import { ConnectionJobSlotCache } from "./connection-job-slot-cache";

const CONNECTION = "connection-1";
const PER_HOST_LIMIT = 3;
const PER_CONNECTION_LIMIT = 15;

const build = () => {
  const keyStore = new InMemoryKeyStore();
  return { keyStore, cache: new ConnectionJobSlotCache(keyStore) };
};

const count = async (keyStore: InMemoryKeyStore, key: string) => Number((await keyStore.getItem(key)) ?? 0);

describe("ConnectionJobSlotCache.tryClaim", () => {
  test("should refuse a host's slot once the per-host limit is reached", async () => {
    // Setup
    const { cache } = build();
    for (let i = 0; i < PER_HOST_LIMIT; i += 1) await cache.tryClaim(CONNECTION, "host-a");

    // Action
    const claimed = await cache.tryClaim(CONNECTION, "host-a");

    // Assert
    expect(claimed).toBe(false);
  });

  test("should cap the connection across every host it reaches", async () => {
    // Setup
    const { cache } = build();
    let claimed = 0;

    // Action
    for (let host = 0; host < 50; host += 1) {
      for (let job = 0; job < PER_HOST_LIMIT; job += 1) {
        if (await cache.tryClaim(CONNECTION, `host-${host}`)) claimed += 1;
      }
    }

    // Assert
    expect(claimed).toBe(PER_CONNECTION_LIMIT);
  });

  test("should give back the connection slot when the per-host limit refuses", async () => {
    // Setup
    const { cache, keyStore } = build();
    for (let i = 0; i < PER_HOST_LIMIT; i += 1) await cache.tryClaim(CONNECTION, "host-a");
    const connectionKey = KeyStorePrefixes.AppConnectionConcurrentJobs(CONNECTION);
    const before = await count(keyStore, connectionKey);

    // Action
    const claimed = await cache.tryClaim(CONNECTION, "host-a");

    // Assert
    expect(claimed).toBe(false);
    expect(await count(keyStore, connectionKey)).toBe(before);
  });

  test("should count a job without a host on the connection key at the per-host limit", async () => {
    // Setup
    const { cache, keyStore } = build();
    for (let i = 0; i < PER_HOST_LIMIT; i += 1) await cache.tryClaim(CONNECTION);

    // Action
    const claimed = await cache.tryClaim(CONNECTION);

    // Assert
    expect(claimed).toBe(false);
    expect(await count(keyStore, KeyStorePrefixes.AppConnectionConcurrentJobs(CONNECTION))).toBe(PER_HOST_LIMIT);
  });

  test("should use the keys pods of the previous release share", async () => {
    // Setup
    const { cache, keyStore } = build();

    // Action
    await cache.tryClaim(CONNECTION, "Host-A");

    // Assert
    expect(await count(keyStore, KeyStorePrefixes.AppConnectionConcurrentJobs(CONNECTION, "Host-A"))).toBe(1);
  });
});

describe("ConnectionJobSlotCache.release", () => {
  test("should free both the host and the connection slot", async () => {
    // Setup
    const { cache, keyStore } = build();
    await cache.tryClaim(CONNECTION, "host-a");

    // Action
    await cache.release(CONNECTION, "host-a");

    // Assert
    expect(await count(keyStore, KeyStorePrefixes.AppConnectionConcurrentJobs(CONNECTION))).toBe(0);
    expect(await count(keyStore, KeyStorePrefixes.AppConnectionConcurrentJobs(CONNECTION, "host-a"))).toBe(0);
  });
});

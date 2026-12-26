import { randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { EXPIRED_KEY_PRUNE_GRACE_MS, freshKeyValueStoreInteger, keyValueStoreDALFactory } from "./key-value-store-dal";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

describe("keyValueStoreDAL version counters", () => {
  const h = setupIntegration();

  const versionKey = () => `test-secret-dal-version:${randomUUID()}`;

  const expireKey = async (key: string, expiredForMs: number) => {
    await h
      .db(TableName.KeyValueStore)
      .where({ key })
      .update({ expiresAt: new Date(Date.now() - expiredForMs) });
  };

  test("should keep serving a new version after cleanup deletes an expired row", async () => {
    // Setup
    const dal = keyValueStoreDALFactory(h.db);
    const key = versionKey();
    const cachedLists = new Map<number, string>();

    const firstVersion = await dal.incrementBy(key, {
      incr: 1,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000)
    });
    cachedLists.set(firstVersion, "old-secret-list");
    expect(await dal.findOneInt(key)).toBe(firstVersion);

    await expireKey(key, EXPIRED_KEY_PRUNE_GRACE_MS + 60_000);
    expect(await dal.findOneInt(key)).toBe(0);

    // Action
    await dal.pruneExpiredKeys();
    const secondVersion = await dal.incrementBy(key, {
      incr: 1,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000)
    });

    // Assert
    expect(await h.db(TableName.KeyValueStore).where({ key }).first()).toBeDefined();
    expect(secondVersion).not.toBe(firstVersion);
    expect(cachedLists.get(secondVersion)).toBeUndefined();
    expect(cachedLists.get(firstVersion)).toBe("old-secret-list");
    expect(await dal.findOneInt(key)).toBe(secondVersion);
    expect(secondVersion).toBeGreaterThanOrEqual(freshKeyValueStoreInteger(Date.now() - 5_000));
  });

  test("should continue the counter when cleanup runs before the prune grace elapses", async () => {
    // Setup
    const dal = keyValueStoreDALFactory(h.db);
    const key = versionKey();
    const firstVersion = await dal.incrementBy(key, {
      incr: 1,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000)
    });
    await expireKey(key, 60_000);

    // Action
    await dal.pruneExpiredKeys();
    const secondVersion = await dal.incrementBy(key, {
      incr: 1,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000)
    });

    // Assert
    expect(secondVersion).toBe(firstVersion + 1);
    expect(await dal.findOneInt(key)).toBe(secondVersion);
  });

  test("should leave unexpired rows in place", async () => {
    // Setup
    const dal = keyValueStoreDALFactory(h.db);
    const key = versionKey();
    const version = await dal.incrementBy(key, {
      incr: 1,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000)
    });

    // Action
    await dal.pruneExpiredKeys();

    // Assert
    expect(await dal.findOneInt(key)).toBe(version);
  });

  test("should increment an existing live row instead of starting over", async () => {
    // Setup
    const dal = keyValueStoreDALFactory(h.db);
    const key = versionKey();
    const firstVersion = await dal.incrementBy(key, {
      incr: 1,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000)
    });

    // Action
    const secondVersion = await dal.incrementBy(key, {
      incr: 1,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000)
    });

    // Assert
    expect(secondVersion).toBe(firstVersion + 1);
  });
});

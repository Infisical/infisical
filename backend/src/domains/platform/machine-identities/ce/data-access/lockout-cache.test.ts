import { randomUUID } from "node:crypto";

import { RateLimitedError } from "@app/domains/lib/errors";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { KeyStorePrefixes } from "@app/keystore/keystore";

import { LockoutCache } from "./lockout-cache";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const SETTINGS = { durationMs: 300, retryCount: 3, retryDelayMs: 300, retryJitterMs: 100 };

const arrange = () => {
  const keyStore = new InMemoryKeyStore();
  const selector = { identityId: randomUUID(), authMethod: "universal-auth", slug: "client-1" };
  return {
    keyStore,
    selector,
    cache: new LockoutCache(keyStore),
    key: KeyStorePrefixes.IdentityLockoutState(selector.identityId, selector.authMethod, selector.slug)
  };
};

describe("LockoutCache.save", () => {
  test("should write the legacy key and payload and index only a locked state", async () => {
    // Setup
    const { keyStore, selector, cache, key } = arrange();

    // Action
    await cache.save(selector, { lockedOut: false, failedAttempts: 1 }, 30);
    const unlocked = await cache.listLockedAuthMethods(selector.identityId);
    await cache.save(selector, { lockedOut: true, failedAttempts: 3 }, 300);

    // Assert
    expect(unlocked).toEqual([]);
    expect(JSON.parse((await keyStore.getItem(key)) as string)).toEqual({ lockedOut: true, failedAttempts: 3 });
    expect(await keyStore.ttl(key)).toBe(300);
    expect(await keyStore.sortedSetMembersPrimary(KeyStorePrefixes.IdentityLockoutIndex(selector.identityId))).toEqual([
      KeyStorePrefixes.IdentityLockoutMember(selector.authMethod, selector.slug)
    ]);
    expect(await cache.listLockedAuthMethods(selector.identityId)).toEqual(["universal-auth"]);
  });
});

describe("LockoutCache.find", () => {
  test("should read a state the previous release wrote and treat an unreadable one as none", async () => {
    // Setup
    const { keyStore, selector, cache, key } = arrange();
    const other = { ...selector, slug: "client-2" };
    await keyStore.setItemWithExpiry(key, 60, JSON.stringify({ lockedOut: true, failedAttempts: 5 }));
    await keyStore.setItemWithExpiry(
      KeyStorePrefixes.IdentityLockoutState(other.identityId, other.authMethod, other.slug),
      60,
      "{"
    );

    // Action
    const found = await Promise.all([cache.find(selector), cache.find(other), cache.find({ ...selector, slug: "x" })]);

    // Assert
    expect(found).toEqual([{ lockedOut: true, failedAttempts: 5 }, undefined, undefined]);
  });
});

describe("LockoutCache.clearForAuthMethod", () => {
  test("should clear every lockout of the method and leave other methods", async () => {
    // Setup
    const { selector, cache } = arrange();
    const second = { ...selector, slug: "client-2" };
    const ldap = { ...selector, authMethod: "ldap-auth", slug: "alice" };
    await Promise.all(
      [selector, second, ldap].map((target) => cache.save(target, { lockedOut: true, failedAttempts: 3 }, 300))
    );

    // Action
    const cleared = await cache.clearForAuthMethod({ identityId: selector.identityId, authMethod: "universal-auth" });

    // Assert
    expect(cleared).toBe(2);
    expect(await cache.find(selector)).toBeUndefined();
    expect(await cache.find(second)).toBeUndefined();
    expect(await cache.find(ldap)).toEqual({ lockedOut: true, failedAttempts: 3 });
    expect(await cache.listLockedAuthMethods(selector.identityId)).toEqual(["ldap-auth"]);
  });
});

describe("LockoutCache.clear", () => {
  test("should remove the state and its index entry", async () => {
    // Setup
    const { selector, cache } = arrange();
    await cache.save(selector, { lockedOut: true, failedAttempts: 3 }, 300);

    // Action
    await cache.clear(selector);

    // Assert
    expect(await cache.find(selector)).toBeUndefined();
    expect(await cache.listLockedAuthMethods(selector.identityId)).toEqual([]);
  });
});

describe("LockoutCache.withLock", () => {
  test("should take the legacy lock key, run the work and release it", async () => {
    // Setup
    const { keyStore, selector, cache, key } = arrange();
    const acquire = vi.spyOn(keyStore, "acquireLock");

    // Action
    const result = await cache.withLock(selector, SETTINGS, async () => "done");
    const again = await cache.withLock(selector, SETTINGS, async () => "again");

    // Assert
    expect([result, again]).toEqual(["done", "again"]);
    expect(acquire).toHaveBeenCalledWith([KeyStorePrefixes.IdentityLockoutLock(key)], 300, {
      retryCount: 3,
      retryDelay: 300,
      retryJitter: 100
    });
  });

  test("should refuse with RateLimitedError when the lock is held, and pass errors from the work through", async () => {
    // Setup
    const { keyStore, selector, cache, key } = arrange();
    const held = await keyStore.acquireLock([KeyStorePrefixes.IdentityLockoutLock(key)]);

    // Action
    const refused = cache.withLock(selector, SETTINGS, async () => "never");

    // Assert
    await expect(refused).rejects.toBeInstanceOf(RateLimitedError);
    await expect(refused).rejects.toThrow("Failed to acquire lock: rate limit exceeded");
    await held.release();
    await expect(
      cache.withLock(selector, SETTINGS, async () => {
        throw new Error("work failed");
      })
    ).rejects.toThrow("work failed");
    expect(await cache.withLock(selector, SETTINGS, async () => "released")).toBe("released");
  });
});

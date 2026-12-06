import { randomUUID } from "node:crypto";

import { IdentityAuthMethod } from "@app/db/schemas";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { setupRedis } from "@app/domains/lib/testing/integration";
import { KeyStorePrefixes } from "@app/keystore/keystore";

import { LockoutCache } from "./lockout-cache";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const LDAP = IdentityAuthMethod.LDAP_AUTH;

const indexKey = (identityId: string) => KeyStorePrefixes.IdentityLockoutIndex(identityId);
const itemKey = (identityId: string, authMethod: string, slug: string) =>
  KeyStorePrefixes.IdentityLockoutState(identityId, authMethod, slug);

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const countingKeyStore = (keyStore: TDomainKeyStore) => {
  const calls = new Map<string, number>();
  const counted = new Proxy(keyStore, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const name = String(property);
        calls.set(name, (calls.get(name) ?? 0) + 1);
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    }
  });
  return { keyStore: counted, calls };
};

// Against a real Redis, because what is under test is server side: the write is a Lua script and expiry is Redis's
// own, which the in-memory key store fakes.
describe("LockoutCache on Redis", () => {
  const redis = setupRedis();

  const arrange = async () => {
    const keyStore = await redis.newKeyStore();
    const identityId = randomUUID();
    const cache = new LockoutCache(keyStore);
    const lockout = (slug: string, expiryInSeconds: number, lockedOut: boolean, authMethod: string = LDAP) =>
      cache.save({ identityId, authMethod, slug }, { lockedOut, failedAttempts: lockedOut ? 3 : 1 }, expiryInSeconds);
    const indexSize = async () => (await keyStore.sortedSetMembersPrimary(indexKey(identityId))).length;
    return { keyStore, identityId, cache, lockout, indexSize };
  };

  test("should round-trip a lockout, with both the item and the index expiring on their own", async () => {
    // Setup
    const { keyStore, identityId, cache, lockout } = await arrange();

    // Action
    await lockout("alice", 300, true);

    // Assert
    expect(await cache.find({ identityId, authMethod: LDAP, slug: "alice" })).toEqual({
      lockedOut: true,
      failedAttempts: 3
    });
    expect(await cache.listLockedAuthMethods(identityId)).toEqual([LDAP]);
    // A key with no TTL is a leak nothing reclaims.
    const itemTtl = await keyStore.ttl(itemKey(identityId, LDAP, "alice"));
    expect(itemTtl).toBeGreaterThan(0);
    expect(itemTtl).toBeLessThanOrEqual(300);
    expect(await keyStore.ttl(indexKey(identityId))).toBeGreaterThan(0);
  });

  test("should only ever grow the index expiry, so a short write cannot cut a long lockout short", async () => {
    // Setup
    const { keyStore, identityId, lockout } = await arrange();
    await lockout("long", 3600, true);

    // Action
    await lockout("short", 30, true);

    // Assert
    expect(await keyStore.ttl(indexKey(identityId))).toBeGreaterThan(300);
  });

  test("should never index a failure counter, so spraying usernames cannot enlarge the list read", async () => {
    // Setup
    const { identityId, cache, lockout, indexSize } = await arrange();

    // Action
    for (let i = 0; i < 500; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await lockout(`sprayed-${i}`, 60, false);
    }

    // Assert
    expect(await indexSize()).toBe(0);
    expect(await cache.listLockedAuthMethods(identityId)).toEqual([]);
    expect(await cache.find({ identityId, authMethod: LDAP, slug: "sprayed-1" })).toEqual({
      lockedOut: false,
      failedAttempts: 1
    });
    await lockout("victim", 300, true);
    expect(await indexSize()).toBe(1);
    expect(await cache.listLockedAuthMethods(identityId)).toEqual([LDAP]);
  });

  test("should not report a member whose lockout has passed, before anything prunes it", async () => {
    // Setup
    const { identityId, cache, lockout, indexSize } = await arrange();
    // Holds the index open past alice's lockout; the index lives as long as its longest lockout.
    await lockout("client-a", 300, true, IdentityAuthMethod.UNIVERSAL_AUTH);
    await lockout("alice", 1, true);

    // Action
    await sleep(1_100);

    // Assert
    expect(await indexSize()).toBe(2);
    expect(await cache.listLockedAuthMethods(identityId)).toEqual([IdentityAuthMethod.UNIVERSAL_AUTH]);
  });

  test("should prune every expired member in one write", async () => {
    // Setup
    const { identityId, cache, lockout, indexSize } = await arrange();
    await lockout("client-a", 300, true, IdentityAuthMethod.UNIVERSAL_AUTH);
    for (let i = 0; i < 400; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await lockout(`old-${i}`, 1, true);
    }
    await sleep(1_100);
    expect(await indexSize()).toBe(401);

    // Action
    await lockout("alice", 300, true);

    // Assert
    expect(await indexSize()).toBe(2);
    expect((await cache.listLockedAuthMethods(identityId)).sort()).toEqual(
      [IdentityAuthMethod.UNIVERSAL_AUTH, LDAP].sort()
    );
  });

  test("should clear one username's item and index member together", async () => {
    // Setup
    const { keyStore, identityId, cache, lockout } = await arrange();
    await lockout("alice", 300, true);
    await lockout("bob", 300, true);

    // Action
    await cache.clear({ identityId, authMethod: LDAP, slug: "alice" });

    // Assert
    expect(await keyStore.getItemPrimary(itemKey(identityId, LDAP, "alice"))).toBeNull();
    expect(await keyStore.sortedSetMembersPrimary(indexKey(identityId))).toEqual([`${LDAP}:bob`]);
  });

  test("should clear every locked username of a method and leave other methods alone", async () => {
    // Setup
    const { keyStore, identityId, cache, lockout } = await arrange();
    await lockout("alice", 300, true);
    await lockout("bob", 300, true);
    await lockout("client-a", 300, true, IdentityAuthMethod.UNIVERSAL_AUTH);

    // Action
    const deleted = await cache.clearForAuthMethod({ identityId, authMethod: LDAP });

    // Assert
    expect(deleted).toBe(2);
    expect(await keyStore.getItemPrimary(itemKey(identityId, LDAP, "alice"))).toBeNull();
    expect(await keyStore.getItemPrimary(itemKey(identityId, LDAP, "bob"))).toBeNull();
    expect(await cache.listLockedAuthMethods(identityId)).toEqual([IdentityAuthMethod.UNIVERSAL_AUTH]);
  });

  test("should read one keyed range per list row, however many keys the store holds", async () => {
    // Setup
    const { keyStore: raw, identityId } = await arrange();
    for (let i = 0; i < 2_000; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await raw.setItemWithExpiry(`lockout-decoy:${identityId}:${i}`, 120, "1");
    }
    const { keyStore, calls } = countingKeyStore(raw);
    const cache = new LockoutCache(keyStore);
    await cache.save({ identityId, authMethod: LDAP, slug: "alice" }, { lockedOut: true, failedAttempts: 3 }, 300);
    calls.clear();

    // Action
    const LIST_READS = 10;
    for (let i = 0; i < LIST_READS; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await cache.listLockedAuthMethods(identityId);
    }
    await cache.find({ identityId, authMethod: LDAP, slug: "alice" });
    await cache.clearForAuthMethod({ identityId, authMethod: LDAP });

    // Assert
    expect(Object.fromEntries(calls)).toEqual({
      sortedSetRangeByScore: LIST_READS,
      getItemPrimary: 1,
      sortedSetMembersPrimary: 1,
      deleteIndexedItems: 1
    });
  });
});

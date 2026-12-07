import { randomUUID } from "node:crypto";

import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";
import { generateCacheKeyFromData } from "@app/lib/crypto/cache";

import { RevocationDenyReason } from "../models/revocation-marker";
import { RevocationCache } from "./revocation-cache";

const tokenOf = (identityId: string) => ({
  tokenId: randomUUID(),
  identityId,
  issuedAtMs: 1_700_000_000_000,
  clientSecretId: "cs",
  authMethod: "universal-auth",
  orgId: "org"
});

const legacyVerdictKey = (token: ReturnType<typeof tokenOf>) =>
  KeyStorePrefixes.IdentityRevocationVerdict(
    token.identityId,
    generateCacheKeyFromData([token.tokenId, token.issuedAtMs, token.clientSecretId, token.authMethod])
  );

describe("RevocationCache.putVerdict", () => {
  test("should write the legacy key, payload and a jittered TTL", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const token = tokenOf(randomUUID());

    // Action
    await new RevocationCache(keyStore).putVerdict(token, { deny: RevocationDenyReason.OrgMembership, v: 7 });

    // Assert
    expect(JSON.parse((await keyStore.getItem(legacyVerdictKey(token))) as string)).toEqual({
      deny: "org-membership",
      v: 7
    });
    const ttl = await keyStore.ttl(legacyVerdictKey(token));
    expect(KeyStoreTtls.IdentityRevocationVerdictBaseInSeconds).toBe(600);
    expect(KeyStoreTtls.IdentityRevocationVerdictJitterInSeconds).toBe(120);
    expect(ttl).toBeGreaterThanOrEqual(480);
    expect(ttl).toBeLessThanOrEqual(720);
  });
});

describe("RevocationCache.findVersionAndVerdict", () => {
  test("should read entries the previous release wrote and treat an unreadable verdict as none", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const identityId = randomUUID();
    const token = tokenOf(identityId);
    const unreadable = tokenOf(identityId);
    await keyStore.setItemWithExpiry(KeyStorePrefixes.IdentityRevocationVersion(identityId), 60, 42);
    await keyStore.setItemWithExpiry(legacyVerdictKey(token), 60, JSON.stringify({ v: 42 }));
    await keyStore.setItemWithExpiry(legacyVerdictKey(unreadable), 60, "{not json");
    const cache = new RevocationCache(keyStore);

    // Action
    const found = await Promise.all([cache.findVersionAndVerdict(token), cache.findVersionAndVerdict(unreadable)]);

    // Assert
    expect(found).toEqual([
      { version: 42, verdict: { v: 42 } },
      { version: 42, verdict: null }
    ]);
  });
});

describe("RevocationCache.findVersionAndVerdict fingerprint", () => {
  test("should not read a verdict back for a renewed JWT or another token, client secret or auth method", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const token = tokenOf(randomUUID());
    const cache = new RevocationCache(keyStore);
    await cache.putVerdict(token, { deny: RevocationDenyReason.Token });

    // Action
    const found = await Promise.all(
      [
        { ...token },
        { ...token, issuedAtMs: token.issuedAtMs + 1000 },
        { ...token, tokenId: randomUUID() },
        { ...token, clientSecretId: "cs2" },
        { ...token, authMethod: "oidc-auth" }
      ].map((variant) => cache.findVersionAndVerdict(variant))
    );

    // Assert
    expect(found.map(({ verdict }) => verdict)).toEqual([{ deny: "token" }, null, null, null, null]);
  });
});

describe("RevocationCache.findVersionAndVerdict corrupt version", () => {
  test("should read a corrupt version as missing in both reads", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const identityId = randomUUID();
    await keyStore.setItemWithExpiry(KeyStorePrefixes.IdentityRevocationVersion(identityId), 60, "not-a-number");
    const cache = new RevocationCache(keyStore);

    // Action
    const found = await cache.findVersionAndVerdict(tokenOf(identityId));
    const seeded = await cache.seedVersion(identityId);

    // Assert
    expect(found.version).toBeNull();
    expect(seeded).toBeNull();
  });
});

describe("RevocationCache.findVersionAndVerdict unknown deny reason", () => {
  test("should read an unknown deny reason as an auth method deny", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const token = tokenOf(randomUUID());
    const cache = new RevocationCache(keyStore);
    await cache.putVerdict(token, { deny: "something-new" as RevocationDenyReason });

    // Action
    const found = await cache.findVersionAndVerdict(token);

    // Assert
    expect(found.verdict).toEqual({ deny: RevocationDenyReason.AuthMethod });
  });
});

describe("RevocationCache.seedVersion", () => {
  test("should seed a missing version under the legacy TTL and keep an existing one", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const fresh = randomUUID();
    const existing = randomUUID();
    await keyStore.setItemWithExpiry(KeyStorePrefixes.IdentityRevocationVersion(existing), 60, 5);
    const cache = new RevocationCache(keyStore);

    // Action
    const seeded = await cache.seedVersion(fresh);
    const kept = await cache.seedVersion(existing);

    // Assert
    expect(seeded).toBeGreaterThan(0);
    expect(kept).toBe(5);
    expect(KeyStoreTtls.IdentityRevocationVersionInSeconds).toBe(604800);
    expect(await keyStore.ttl(KeyStorePrefixes.IdentityRevocationVersion(fresh))).toBe(604800);
  });
});

describe("RevocationCache.bumpVersion", () => {
  test("should increment an existing version and seed a missing one from the clock", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const existing = randomUUID();
    const missing = randomUUID();
    await keyStore.setItemWithExpiry(KeyStorePrefixes.IdentityRevocationVersion(existing), 60, 5);
    const cache = new RevocationCache(keyStore);
    const before = Date.now();

    // Action
    await cache.bumpVersion(existing);
    await cache.bumpVersion(missing);

    // Assert
    expect(Number(await keyStore.getItem(KeyStorePrefixes.IdentityRevocationVersion(existing)))).toBe(6);
    expect(Number(await keyStore.getItem(KeyStorePrefixes.IdentityRevocationVersion(missing)))).toBeGreaterThan(before);
    expect(await keyStore.ttl(KeyStorePrefixes.IdentityRevocationVersion(existing))).toBe(604800);
  });
});

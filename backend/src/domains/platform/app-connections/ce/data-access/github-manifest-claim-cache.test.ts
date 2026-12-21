import { describe, expect, test } from "vitest";

import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { KeyStorePrefixes } from "@app/keystore/keystore";

import { GitHubManifestClaimCache } from "./github-manifest-claim-cache";

const build = () => {
  const keyStore = new InMemoryKeyStore();
  return { keyStore, cache: new GitHubManifestClaimCache(keyStore) };
};

const orgScope = { orgId: "org-1", projectId: null };
const projectScope = { orgId: "org-1", projectId: "proj-1" };

describe("GitHubManifestClaimCache", () => {
  test("a state token is claimed once, until released", async () => {
    const { cache } = build();

    expect(await cache.claimState("jti-1", 600)).toBe(true);
    expect(await cache.claimState("jti-1", 600)).toBe(false);
    expect(await cache.claimState("jti-2", 600)).toBe(true);

    await cache.releaseState("jti-1");
    expect(await cache.claimState("jti-1", 600)).toBe(true);
  });

  test("a name is locked per scope, until released", async () => {
    const { cache } = build();

    expect(await cache.claimName(orgScope, "sync")).toBe(true);
    expect(await cache.claimName(orgScope, "sync")).toBe(false);
    expect(await cache.claimName(projectScope, "sync")).toBe(true);

    await cache.releaseName(orgScope, "sync");
    expect(await cache.claimName(orgScope, "sync")).toBe(true);
  });

  // Pods of the previous release read and write the same keys during a rolling deploy.
  test("writes the keys the key store prefixes name", async () => {
    const { cache, keyStore } = build();

    await cache.claimState("jti-1", 600);
    await cache.claimName(orgScope, "sync");
    await cache.claimName(projectScope, "sync");

    expect(await keyStore.getItem(KeyStorePrefixes.UsedGitHubManifestState("jti-1"))).toBe("1");
    expect(await keyStore.getItem(KeyStorePrefixes.GitHubManifestNameLock("org-1", null, "sync"))).toBe("1");
    expect(await keyStore.getItem(KeyStorePrefixes.GitHubManifestNameLock("org-1", "proj-1", "sync"))).toBe("1");
  });
});

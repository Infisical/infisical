import { createHash } from "node:crypto";

import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { KeyStorePrefixes } from "@app/keystore/keystore";

import { SAML_ASSERTION_REPLAY_KEYS, SamlAssertionReplayCache } from "./saml-assertion-replay-cache";

describe("SamlAssertionReplayCache", () => {
  test("should use the exact key legacy SAML login claims", () => {
    // Action
    const key = SAML_ASSERTION_REPLAY_KEYS.assertion("saml-1", "abc123");

    // Assert
    expect(key).toBe(KeyStorePrefixes.SamlAssertionReplay("saml-1", "abc123"));
  });

  test("should claim an assertion once per config, until its window ends", async () => {
    // Setup
    let now = Date.parse("2026-01-01T00:00:00Z");
    const keyStore = new InMemoryKeyStore(() => now);
    const cache = new SamlAssertionReplayCache(keyStore);
    const assertionIdHash = createHash("sha256").update("_assertion-1").digest("hex");

    // Action
    const first = await cache.claim({ samlConfigId: "saml-1", assertionId: "_assertion-1", ttlSeconds: 120 });
    const replay = await cache.claim({ samlConfigId: "saml-1", assertionId: "_assertion-1", ttlSeconds: 120 });
    const otherConfig = await cache.claim({ samlConfigId: "saml-2", assertionId: "_assertion-1", ttlSeconds: 120 });
    now += 121 * 1000;
    const afterWindow = await cache.claim({ samlConfigId: "saml-1", assertionId: "_assertion-1", ttlSeconds: 120 });

    // Assert
    expect(first).toEqual({ claimed: true, assertionIdHash });
    expect(replay).toEqual({ claimed: false, assertionIdHash });
    expect(otherConfig.claimed).toBe(true);
    expect(afterWindow.claimed).toBe(true);
    expect(await keyStore.getItem(`saml-assertion-replay:saml-1:${assertionIdHash}`)).toBe("1");
  });
});

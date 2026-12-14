import { describe, expect, test, vi } from "vitest";

import { inMemoryKeyStore } from "@app/keystore/memory";

import { claimOidcTokenUse, OIDC_TOKEN_REPLAY_FALLBACK_TTL_SECONDS } from "./identity-oidc-auth-fns";

const NOW = Date.parse("2026-12-14T10:00:00Z");
const token = (claims: Record<string, unknown> = {}) => ({ jti: "token-1", exp: NOW / 1000 + 300, ...claims });

describe("claimOidcTokenUse", () => {
  const claim = (keyStore: ReturnType<typeof inMemoryKeyStore>, overrides: Record<string, unknown> = {}) =>
    claimOidcTokenUse({
      keyStore,
      rootOrgId: "org-1",
      issuer: "https://idp.example.com",
      tokenData: token(),
      now: NOW,
      ...overrides
    });

  test("accepts a token once and refuses it the second time", async () => {
    const keyStore = inMemoryKeyStore();

    expect(await claim(keyStore)).toBe(true);
    expect(await claim(keyStore)).toBe(false);
  });

  test("accepts another token, another issuer and another organization", async () => {
    const keyStore = inMemoryKeyStore();
    await claim(keyStore);

    expect(await claim(keyStore, { tokenData: token({ jti: "token-2" }) })).toBe(true);
    expect(await claim(keyStore, { issuer: "https://other-idp.example.com" })).toBe(true);
    expect(await claim(keyStore, { rootOrgId: "org-2" })).toBe(true);
  });

  test("accepts a token with no jti every time", async () => {
    const keyStore = inMemoryKeyStore();

    expect(await claim(keyStore, { tokenData: token({ jti: undefined }) })).toBe(true);
    expect(await claim(keyStore, { tokenData: token({ jti: undefined }) })).toBe(true);
  });

  test("remembers the token until it expires, or for the fallback window when it has no exp", async () => {
    const setItemWithExpiryNX = vi.fn().mockResolvedValue("OK");

    await claim({ setItemWithExpiryNX } as never);
    await claim({ setItemWithExpiryNX } as never, { tokenData: token({ exp: undefined }) });

    expect(setItemWithExpiryNX.mock.calls.map(([, ttlSeconds]) => ttlSeconds as number)).toEqual([
      300,
      OIDC_TOKEN_REPLAY_FALLBACK_TTL_SECONDS
    ]);
  });
});

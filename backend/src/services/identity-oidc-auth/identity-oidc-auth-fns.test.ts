import { describe, expect, test, vi } from "vitest";

import { inMemoryKeyStore } from "@app/keystore/memory";

import {
  claimOidcTokenUse,
  OIDC_TOKEN_REPLAY_FALLBACK_TTL_SECONDS,
  OIDC_TOKEN_REPLAY_MARGIN_SECONDS
} from "./identity-oidc-auth-fns";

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

  test("claims a token once and refuses it the second time", async () => {
    const keyStore = inMemoryKeyStore();

    expect((await claim(keyStore)).status).toBe("claimed");
    expect((await claim(keyStore)).status).toBe("already-used");
  });

  test("claims another token, another issuer and another organization", async () => {
    const keyStore = inMemoryKeyStore();
    await claim(keyStore);

    expect((await claim(keyStore, { tokenData: token({ jti: "token-2" }) })).status).toBe("claimed");
    expect((await claim(keyStore, { issuer: "https://other-idp.example.com" })).status).toBe("claimed");
    expect((await claim(keyStore, { rootOrgId: "org-2" })).status).toBe("claimed");
  });

  test("claims a token with no jti every time and writes no replay key", async () => {
    const keyStore = inMemoryKeyStore();

    expect(await claim(keyStore, { tokenData: token({ jti: undefined }) })).toEqual({ status: "claimed" });
    expect(await claim(keyStore, { tokenData: token({ jti: undefined }) })).toEqual({ status: "claimed" });
  });

  test("refuses a token that expired after it was verified, and writes no replay key", async () => {
    const setItemWithExpiryNX = vi.fn().mockResolvedValue("OK");

    const atExpiry = await claim({ setItemWithExpiryNX } as never, { now: NOW + 300 * 1000 });
    const afterExpiry = await claim({ setItemWithExpiryNX } as never, { now: NOW + 301 * 1000 });

    expect([atExpiry, afterExpiry]).toEqual([{ status: "expired" }, { status: "expired" }]);
    expect(setItemWithExpiryNX).not.toHaveBeenCalled();
  });

  test("lets the token log in again once its replay key is deleted", async () => {
    const keyStore = inMemoryKeyStore();
    const first = await claim(keyStore);

    await keyStore.deleteItem((first as { replayKey: string }).replayKey);

    expect((await claim(keyStore)).status).toBe("claimed");
  });

  test("remembers the token past its expiry, or for the fallback window when it has no exp", async () => {
    const setItemWithExpiryNX = vi.fn().mockResolvedValue("OK");

    await claim({ setItemWithExpiryNX } as never);
    await claim({ setItemWithExpiryNX } as never, { now: NOW + 299_500 });
    await claim({ setItemWithExpiryNX } as never, { tokenData: token({ exp: undefined }) });

    expect(setItemWithExpiryNX.mock.calls.map(([, ttlSeconds]) => ttlSeconds as number)).toEqual([
      300 + OIDC_TOKEN_REPLAY_MARGIN_SECONDS,
      1 + OIDC_TOKEN_REPLAY_MARGIN_SECONDS,
      OIDC_TOKEN_REPLAY_FALLBACK_TTL_SECONDS
    ]);
  });
});

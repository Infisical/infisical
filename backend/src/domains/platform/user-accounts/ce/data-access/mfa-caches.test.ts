import { beforeAll, describe, expect, test, vi } from "vitest";

import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { KeyStorePrefixes } from "@app/keystore/keystore";
import { MfaMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { MfaSession, MfaSessionStatus, MfaStepUpResource } from "../models/mfa-session";
import { MfaChallengeCache } from "./mfa-challenge-cache";
import { MfaLockoutCache } from "./mfa-lockout-cache";
import { MfaSessionCache } from "./mfa-session-cache";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

describe("MFA caches keep the wire format pods of the previous release read", () => {
  test("reads a session entry the previous release wrote", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const legacy = {
      sessionId: "session-1",
      userId: "user-1",
      resourceId: MfaStepUpResource.MfaManagement,
      status: "PENDING",
      mfaMethod: "email",
      initiatingTokenVersionId: "login-1",
      allowCliHandoff: true
    };
    await keyStore.setItemWithExpiry(KeyStorePrefixes.MfaSession("session-1"), 300, JSON.stringify(legacy));

    // Action
    const session = await new MfaSessionCache(keyStore).find("session-1");

    // Assert
    expect(session?.toJSON()).toEqual(legacy);
  });

  test("writes a session entry with the same field names and values", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const session = MfaSession.create({
      userId: "user-1",
      resourceId: MfaStepUpResource.MfaActivation,
      mfaMethod: MfaMethod.TOTP,
      initiatingTokenVersionId: "login-1"
    });

    // Action
    await new MfaSessionCache(keyStore).put(session.activate(), 300);

    // Assert
    const raw = JSON.parse((await keyStore.getItem(KeyStorePrefixes.MfaSession(session.id))) as string) as unknown;
    expect(raw).toEqual({
      sessionId: session.id,
      userId: "user-1",
      resourceId: "mfa-activation",
      status: MfaSessionStatus.ACTIVE,
      mfaMethod: "totp",
      initiatingTokenVersionId: "login-1"
    });
    expect(session.id).toMatch(/^[0-9a-f]{64}$/);
  });

  test("stores the WebAuthn challenge, used TOTP code and email cooldown under their legacy keys", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const cache = new MfaChallengeCache(keyStore);

    // Action
    await cache.putWebAuthnChallenge("user-1", "challenge");
    await cache.claimTotpCode("user-1", "123456");
    await cache.claimEmailCodeSlot("user-1");

    // Assert
    expect(await keyStore.getItem(`webauthn-challenge:user-1`)).toBe("challenge");
    expect(await keyStore.getItem(`used-totp-code:user-1:123456`)).toBe("1");
    expect(await keyStore.getItem(KeyStorePrefixes.MfaCodeResendCooldown("user-1"))).toBe("1");
  });

  test("stores the recent-auth marker as the proven factor under the session's key and the lockout as 1", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const cache = new MfaLockoutCache(keyStore);

    // Action
    await cache.putRecentAuth("user-1", "login-1", MfaMethod.WEBAUTHN);
    await cache.lockStepUp("user-1");

    // Assert
    expect(await keyStore.getItem(`recent-mfa-auth:user-1:login-1`)).toBe("webauthn");
    expect(await keyStore.getItem(`user-step-up-mfa-lockout:user-1`)).toBe("1");
  });
});

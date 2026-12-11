import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";

import { PermissionDeniedError } from "@app/domains/lib/errors";
import { SmtpTemplates } from "@app/domains/lib/mail";
import { KeyStorePrefixes } from "@app/keystore/keystore";
import { MfaMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { RECOVERY_CODE_MFA_ASSURANCE } from "../../models/mfa-policy";
import { TokenType } from "../../models/one-time-token";
import { arrangeMfa } from "../../testing/arrange-mfa";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("MfaLockoutService.reserveStepUpMfaAttempt", () => {
  test("allows attempts up to the cap", async () => {
    // Setup
    const { mfaLockoutService, addUser } = arrangeMfa();
    const user = addUser();

    // Action and assert
    for (let attempt = 0; attempt < 5; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      await expect(mfaLockoutService.reserveStepUpMfaAttempt(user.id)).resolves.toBeUndefined();
    }
    await expect(mfaLockoutService.enforceStepUpMfaLockStatus(user.id)).resolves.toBeUndefined();
  });

  test("engages the lockout and clears the counter once the cap is exceeded", async () => {
    // Setup
    const { mfaLockoutService, keyStore, addUser } = arrangeMfa();
    const user = addUser();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      await mfaLockoutService.reserveStepUpMfaAttempt(user.id);
    }

    // Action
    const error = await mfaLockoutService.reserveStepUpMfaAttempt(user.id).catch((err: unknown) => err);

    // Assert
    expect(error).toBeInstanceOf(PermissionDeniedError);
    expect((error as PermissionDeniedError).name).toBe("UserLocked");
    expect(await keyStore.getItem(KeyStorePrefixes.UserStepUpMfaLockout(user.id))).toBe("1");
    expect(await keyStore.getItem(KeyStorePrefixes.UserStepUpMfaAttempts(user.id))).toBeNull();
    await expect(mfaLockoutService.enforceStepUpMfaLockStatus(user.id)).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("resetting clears the lockout window", async () => {
    // Setup
    const { mfaLockoutService, keyStore, addUser } = arrangeMfa();
    const user = addUser();
    await keyStore.setItemWithExpiry(KeyStorePrefixes.UserStepUpMfaLockout(user.id), 120, "1");

    // Action
    await mfaLockoutService.resetStepUpMfaLockStatus(user.id);

    // Assert
    await expect(mfaLockoutService.enforceStepUpMfaLockStatus(user.id)).resolves.toBeUndefined();
  });
});

describe("MfaLockoutService.enforceStepUpMfaLockStatus", () => {
  test("passes when no lockout window is active", async () => {
    const { mfaLockoutService, addUser } = arrangeMfa();
    const user = addUser();

    await expect(mfaLockoutService.enforceStepUpMfaLockStatus(user.id)).resolves.toBeUndefined();
  });

  test("rejects with a minutes message while the window is active", async () => {
    const { mfaLockoutService, keyStore, addUser } = arrangeMfa();
    const user = addUser();
    await keyStore.setItemWithExpiry(KeyStorePrefixes.UserStepUpMfaLockout(user.id), 120, "1");

    await expect(mfaLockoutService.enforceStepUpMfaLockStatus(user.id)).rejects.toThrow(/2 minutes/);
  });

  test("rejects with a seconds message for a sub-minute window", async () => {
    const { mfaLockoutService, keyStore, addUser } = arrangeMfa();
    const user = addUser();
    await keyStore.setItemWithExpiry(KeyStorePrefixes.UserStepUpMfaLockout(user.id), 45, "1");

    await expect(mfaLockoutService.enforceStepUpMfaLockStatus(user.id)).rejects.toThrow(/45 seconds/);
  });
});

describe("MfaLockoutService recent-auth is bound to the session, not the user", () => {
  test("a different session does not see another session's recent auth", async () => {
    const { mfaLockoutService, addUser } = arrangeMfa();
    const user = addUser();

    await mfaLockoutService.recordRecentMfaAuth(user.id, "session-a", MfaMethod.TOTP);

    await expect(mfaLockoutService.hasRecentMfaAuth(user.id, "session-a", [MfaMethod.TOTP])).resolves.toBe(true);
    await expect(mfaLockoutService.hasRecentMfaAuth(user.id, "session-b", [MfaMethod.TOTP])).resolves.toBe(false);
  });

  test("a proven factor only covers actions that would challenge it", async () => {
    const { mfaLockoutService, addUser } = arrangeMfa();
    const user = addUser();
    await mfaLockoutService.recordRecentMfaAuth(user.id, "session-a", MfaMethod.EMAIL);

    await expect(
      mfaLockoutService.hasRecentMfaAuth(user.id, "session-a", [MfaMethod.TOTP, MfaMethod.EMAIL])
    ).resolves.toBe(true);
    await expect(mfaLockoutService.hasRecentMfaAuth(user.id, "session-a", [MfaMethod.TOTP])).resolves.toBe(false);
  });

  test("a recovery-code login covers every action", async () => {
    const { mfaLockoutService, addUser } = arrangeMfa();
    const user = addUser();
    await mfaLockoutService.recordRecentMfaAuth(user.id, "session-a", RECOVERY_CODE_MFA_ASSURANCE);

    await expect(mfaLockoutService.hasRecentMfaAuth(user.id, "session-a", [MfaMethod.WEBAUTHN])).resolves.toBe(true);
  });

  test("a legacy marker that carries no factor is not honoured", async () => {
    const { mfaLockoutService, keyStore, addUser } = arrangeMfa();
    const user = addUser();
    await keyStore.setItemWithExpiry(KeyStorePrefixes.RecentMfaAuth(user.id, "session-a"), 600, "1");

    await expect(mfaLockoutService.hasRecentMfaAuth(user.id, "session-a", [MfaMethod.EMAIL])).resolves.toBe(false);
  });

  test("clearing drops only that session's marker", async () => {
    const { mfaLockoutService, addUser } = arrangeMfa();
    const user = addUser();
    await mfaLockoutService.recordRecentMfaAuth(user.id, "session-a", MfaMethod.TOTP);
    await mfaLockoutService.recordRecentMfaAuth(user.id, "session-b", MfaMethod.TOTP);

    await mfaLockoutService.clearRecentMfaAuth(user.id, "session-a");

    await expect(mfaLockoutService.hasRecentMfaAuth(user.id, "session-a", [MfaMethod.TOTP])).resolves.toBe(false);
    await expect(mfaLockoutService.hasRecentMfaAuth(user.id, "session-b", [MfaMethod.TOTP])).resolves.toBe(true);
  });
});

describe("MfaLockoutService.handleFailedMfaAttempt progressive lockout", () => {
  test.each([
    [5, 5],
    [10, 30],
    [15, 60]
  ])("applies a temporary lock at %i consecutive failures (%i min)", async (count, minutes) => {
    // Setup
    const now = new Date("2026-07-12T00:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const { mfaLockoutService, userStore, addUser } = arrangeMfa();
    const user = addUser({ consecutiveFailedMfaAttempts: count - 1 });

    // Action
    await mfaLockoutService.handleFailedMfaAttempt(user.id);

    // Assert
    const saved = userStore.row(user.id);
    expect(saved?.consecutiveFailedMfaAttempts).toBe(count);
    expect(saved?.temporaryLockDateEnd).toEqual(new Date(now.getTime() + minutes * 60 * 1000));
    expect(saved?.isLocked).toBeFalsy();
  });

  test("permanently locks the account once the delays are exhausted and emails an unlock link", async () => {
    // Setup
    const { mfaLockoutService, userStore, mailer, addUser } = arrangeMfa();
    const user = addUser({ consecutiveFailedMfaAttempts: 19 });

    // Action
    await mfaLockoutService.handleFailedMfaAttempt(user.id);

    // Assert
    expect(userStore.row(user.id)).toMatchObject({ isLocked: true, temporaryLockDateEnd: null });
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({ template: SmtpTemplates.UnlockAccount, recipients: [user.email] });
  });

  test("sends the unlock email once however many failures follow", async () => {
    // Setup
    const { mfaLockoutService, mailer, addUser } = arrangeMfa();
    const user = addUser({ consecutiveFailedMfaAttempts: 19 });

    // Action
    await mfaLockoutService.handleFailedMfaAttempt(user.id);
    await mfaLockoutService.handleFailedMfaAttempt(user.id);

    // Assert
    expect(mailer.sent).toHaveLength(1);
  });

  test("does not lock on a non-interval failure count", async () => {
    // Setup
    const { mfaLockoutService, userStore, mailer, addUser } = arrangeMfa();
    const user = addUser({ consecutiveFailedMfaAttempts: 2 });

    // Action
    await mfaLockoutService.handleFailedMfaAttempt(user.id);

    // Assert
    expect(userStore.row(user.id)).toMatchObject({ consecutiveFailedMfaAttempts: 3 });
    expect(userStore.row(user.id)?.temporaryLockDateEnd).toBeFalsy();
    expect(mailer.sent).toHaveLength(0);
  });

  test("a successful verification resets the failure count", async () => {
    const { mfaLockoutService, userStore, addUser } = arrangeMfa();
    const user = addUser({ consecutiveFailedMfaAttempts: 4 });

    await mfaLockoutService.resetMfaLockStatus(user.id);

    expect(userStore.row(user.id)?.consecutiveFailedMfaAttempts).toBe(0);
  });
});

describe("MfaLockoutService.unlockUser", () => {
  test("a valid unlock token lifts the lock and cannot be replayed", async () => {
    // Setup
    const { mfaLockoutService, oneTimeTokenService, userStore, addUser } = arrangeMfa();
    const user = addUser({ isLocked: true, consecutiveFailedMfaAttempts: 20 });
    const token = await oneTimeTokenService.issue({ type: TokenType.TOKEN_USER_UNLOCK, userId: user.id });

    // Action
    await mfaLockoutService.unlockUser(user.id, token);

    // Assert
    expect(userStore.row(user.id)).toMatchObject({ isLocked: false, consecutiveFailedMfaAttempts: 0 });
    await expect(mfaLockoutService.unlockUser(user.id, token)).rejects.toThrow();
  });

  test("a wrong token leaves the account locked", async () => {
    const { mfaLockoutService, userStore, addUser } = arrangeMfa();
    const user = addUser({ isLocked: true });

    await expect(mfaLockoutService.unlockUser(user.id, "wrong")).rejects.toThrow();

    expect(userStore.row(user.id)?.isLocked).toBe(true);
  });
});

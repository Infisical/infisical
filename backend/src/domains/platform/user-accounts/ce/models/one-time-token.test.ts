import { randomUUID } from "node:crypto";

import { AuthTokensSchema } from "@app/db/schemas";

import { FailedAttemptOutcome, OneTimeToken, TokenType } from "./one-time-token";

const token = (overrides: { triesLeft?: number | null; expiresAt?: Date } = {}) =>
  OneTimeToken.restore(
    AuthTokensSchema.parse({
      id: randomUUID(),
      type: TokenType.TOKEN_EMAIL_MFA,
      tokenHash: "hash",
      userId: randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides
    })
  );

describe("OneTimeToken.failedAttemptOutcome", () => {
  test("should count tries down and use the token up on its last try", () => {
    // Setup
    const tokens = [
      token({ triesLeft: 3 }),
      token({ triesLeft: 1 }),
      token({ triesLeft: 0 }),
      token({ triesLeft: null })
    ];

    // Action
    const outcomes = tokens.map((t) => t.failedAttemptOutcome());

    // Assert
    expect(outcomes).toEqual([
      FailedAttemptOutcome.Decremented,
      FailedAttemptOutcome.Exhausted,
      FailedAttemptOutcome.Exhausted,
      FailedAttemptOutcome.Unlimited
    ]);
  });
});

describe("OneTimeToken.isExpired", () => {
  test("should be expired once its expiry has passed", () => {
    // Setup
    const now = new Date();
    const live = token({ expiresAt: new Date(now.getTime() + 1) });
    const expired = token({ expiresAt: new Date(now.getTime() - 1) });

    // Action
    const results = [live.isExpired(now), expired.isExpired(now)];

    // Assert
    expect(results).toEqual([false, true]);
  });
});

describe("OneTimeToken.policyFor", () => {
  test("should keep the legacy lifetimes, tries and code formats", () => {
    // Setup
    const minute = 60_000;

    // Action
    const policies = {
      mfa: OneTimeToken.policyFor(TokenType.TOKEN_EMAIL_MFA),
      invite: OneTimeToken.policyFor(TokenType.TOKEN_EMAIL_ORG_INVITATION),
      reset: OneTimeToken.policyFor(TokenType.TOKEN_EMAIL_PASSWORD_RESET),
      pam: OneTimeToken.policyFor(TokenType.TOKEN_PAM_WS_TICKET)
    };

    // Assert
    expect(policies.mfa).toMatchObject({ format: { kind: "six-digit" }, lifetimeMs: 5 * minute, triesLeft: 3 });
    expect(policies.invite).toMatchObject({ format: { kind: "hex", bytes: 16 }, lifetimeMs: 3 * 24 * 60 * minute });
    expect(policies.invite.triesLeft).toBeUndefined();
    expect(policies.reset).toMatchObject({ format: { kind: "hex", bytes: 32 }, lifetimeMs: 24 * 60 * minute });
    expect(policies.pam).toMatchObject({ lifetimeMs: 30_000, triesLeft: 1 });
  });
});

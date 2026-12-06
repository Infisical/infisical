import { LockoutPolicy } from "./lockout-policy";

const policy = (overrides: Partial<Parameters<typeof LockoutPolicy.restore>[0]> = {}) =>
  LockoutPolicy.restore({
    lockoutEnabled: true,
    lockoutThreshold: 3,
    lockoutDurationSeconds: 300,
    lockoutCounterResetSeconds: 30,
    ...overrides
  });

describe("LockoutPolicy.refuses", () => {
  test("should refuse a locked state only while lockout is enabled", () => {
    // Setup
    const locked = { lockedOut: true, failedAttempts: 3 };

    // Action
    const results = [
      policy().refuses(locked),
      policy({ lockoutEnabled: false }).refuses(locked),
      policy().refuses(undefined)
    ];

    // Assert
    expect(results).toEqual([true, false, false]);
  });
});

describe("LockoutPolicy.recordFailure", () => {
  test("should count a failure and keep it for the counter reset window below the threshold", () => {
    // Setup
    const lockout = policy();

    // Action
    const result = lockout.recordFailure(undefined);

    // Assert
    expect(result).toEqual({ state: { lockedOut: false, failedAttempts: 1 }, expiryInSeconds: 30 });
  });

  test("should lock out at the threshold and keep it for the lockout duration", () => {
    // Setup
    const lockout = policy();

    // Action
    const result = lockout.recordFailure({ lockedOut: false, failedAttempts: 2 });

    // Assert
    expect(result).toEqual({ state: { lockedOut: true, failedAttempts: 3 }, expiryInSeconds: 300 });
  });
});

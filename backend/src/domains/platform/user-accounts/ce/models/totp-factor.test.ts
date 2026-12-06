import { authenticator } from "otplib";

import { TotpFactor } from "./totp-factor";

const SECRET = "JBSWY3DPEHPK3PXP";
const OTHER_SECRET = "KRSXG5CTMVRXEZLU";
const NOW = new Date("2026-01-01T00:00:15.000Z").getTime();
const STEP_MS = 30 * 1000;

// The "cipher" here only reverses the bytes, so a test can tell the secret was decrypted before use.
const reverse = (buffer: Buffer) => Buffer.from(buffer).reverse();

const factor = () =>
  TotpFactor.restore({
    id: "factor-1",
    userId: "user-1",
    encryptedSecret: reverse(Buffer.from(SECRET)),
    isVerified: true
  });

describe("TotpFactor.secret", () => {
  test("should return the decrypted secret", () => {
    // Action
    const secret = factor().secret(reverse);

    // Assert
    expect(secret).toBe(SECRET);
  });
});

describe("TotpFactor.matches", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("should accept the current code", () => {
    // Action
    const matches = factor().matches(authenticator.generate(SECRET), reverse);

    // Assert
    expect(matches).toBe(true);
  });

  test("should accept the code from one step earlier", () => {
    // Setup
    const previous = authenticator.generate(SECRET);
    vi.setSystemTime(NOW + STEP_MS);

    // Action
    const matches = factor().matches(previous, reverse);

    // Assert
    expect(matches).toBe(true);
  });

  test("should refuse a code from two steps earlier", () => {
    // Setup
    const stale = authenticator.generate(SECRET);
    vi.setSystemTime(NOW + 2 * STEP_MS);

    // Action
    const matches = factor().matches(stale, reverse);

    // Assert
    expect(matches).toBe(false);
  });

  test("should refuse a code made from another secret", () => {
    // Setup
    const other = authenticator.generate(OTHER_SECRET);

    // Action
    const matches = factor().matches(other, reverse);

    // Assert
    expect(matches).toBe(false);
  });
});

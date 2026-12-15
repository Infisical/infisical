import { assertIamTokenLifetime } from "./helpers";

describe("assertIamTokenLifetime", () => {
  const now = 1_700_000_000;

  test("should refuse a token with no expiry", () => {
    // Action
    const problem = assertIamTokenLifetime({}, now);

    // Assert
    expect(problem).toBe("missing_expiry");
  });

  test("should refuse a null payload", () => {
    // Action
    const problem = assertIamTokenLifetime(null, now);

    // Assert
    expect(problem).toBe("missing_expiry");
  });

  test("should refuse an expired token", () => {
    // Action
    const problem = assertIamTokenLifetime({ exp: now - 1 }, now);

    // Assert
    expect(problem).toBe("expired");
  });

  test("should refuse an expiry beyond the 12 hour cap", () => {
    // Action
    const problem = assertIamTokenLifetime({ exp: now + 12 * 60 * 60 + 1 }, now);

    // Assert
    expect(problem).toBe("lifetime_too_long");
  });

  test("should accept an expiry inside the cap", () => {
    // Action
    const problem = assertIamTokenLifetime({ exp: now + 600 }, now);

    // Assert
    expect(problem).toBeNull();
  });
});

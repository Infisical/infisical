import { RuleViolationError } from "@app/domains/lib/errors";

import { TemplateUrlGuard } from "./client";

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getConfig: () => ({ isDevelopmentMode: false, ALLOW_INTERNAL_IP_CONNECTIONS: false })
}));

vi.mock("@app/lib/logger", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

// The check for hosts Infisical itself uses reads the database and Redis settings, which this test has none of.
vi.mock("@app/lib/validator/validate-host", () => ({
  verifyHostInputValidity: vi.fn(() => Promise.resolve())
}));

// Literal IPs skip resolution, so every lookup here is a host that does not resolve.
vi.mock("node:dns/promises", () => ({
  default: {
    lookup: vi.fn(() =>
      Promise.reject(Object.assign(new Error("getaddrinfo ENOTFOUND idp.invalid"), { code: "ENOTFOUND" }))
    )
  }
}));

describe("TemplateUrlGuard.assertAllowed", () => {
  test("should pass the URL validator's refusal of a private address through unchanged", async () => {
    // Setup
    const guard = new TemplateUrlGuard();

    // Action
    const result = guard.assertAllowed("https://10.0.0.1");

    // Assert
    await expect(result).rejects.toMatchObject({ name: "BadRequest", message: "Local IPs not allowed as URL" });
  });

  test("should allow a public address", async () => {
    // Setup
    const guard = new TemplateUrlGuard();

    // Action
    const result = guard.assertAllowed("https://8.8.8.8");

    // Assert
    await expect(result).resolves.toBeUndefined();
  });
});

describe("TemplateUrlGuard.assertResolvable", () => {
  test("should pass the URL validator's refusal of a private address through unchanged", async () => {
    // Setup
    const guard = new TemplateUrlGuard();

    // Action
    const result = guard.assertResolvable("ldap://10.0.0.1", "LDAP URL");

    // Assert
    await expect(result).rejects.toMatchObject({ name: "BadRequest", message: "Local IPs not allowed as URL" });
  });

  test("should refuse a host that does not resolve as a rule violation naming the field", async () => {
    // Setup
    const guard = new TemplateUrlGuard();

    // Action
    const error = await guard
      .assertResolvable("https://idp.invalid", "OIDC discovery URL")
      .catch((err: unknown) => err);

    // Assert
    expect(error).toBeInstanceOf(RuleViolationError);
    expect((error as Error).message).toBe(
      "Could not resolve the host of the OIDC discovery URL 'https://idp.invalid/'. Check the URL and that the host resolves from Infisical."
    );
  });

  test("should refuse a URL that does not parse as a rule violation", async () => {
    // Setup
    const guard = new TemplateUrlGuard();

    // Action
    const result = guard.assertResolvable("not a url", "LDAP URL");

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
  });

  test("should keep credentials in the URL out of the message", async () => {
    // Setup
    const guard = new TemplateUrlGuard();

    // Action
    const error = await guard
      .assertResolvable("ldap://missing.invalid/?token=secret", "LDAP URL")
      .catch((err: unknown) => err);

    // Assert
    expect((error as Error).message).toContain("ldap://missing.invalid/?token=[REDACTED]");
    expect((error as Error).message).not.toContain("secret");
  });
});

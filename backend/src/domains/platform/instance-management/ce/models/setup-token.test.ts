import { PermissionDeniedError } from "@app/domains/lib/errors";
import { crypto } from "@app/lib/crypto/cryptography";

import { SetupToken } from "./setup-token";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const CONFIGURED = "sample-setup-token";

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterAll(() => {
  delete process.env.FIPS_ENABLED;
});

describe("SetupToken.assertMatches", () => {
  test.each([undefined, "", "anything"])("should accept %j when no token is configured", (provided) => {
    // Setup
    const open = [SetupToken.of(undefined), SetupToken.of("")];

    // Action
    const assertAll = () => open.forEach((token) => token.assertMatches(provided));

    // Assert
    expect(assertAll).not.toThrow();
  });

  test.each([[CONFIGURED], [`  ${CONFIGURED}\n`]])("should accept the configured token given as %j", (provided) => {
    // Setup
    const token = SetupToken.of(CONFIGURED);

    // Action
    const assert = () => token.assertMatches(provided);

    // Assert
    expect(assert).not.toThrow();
  });

  test.each([
    ["missing", undefined],
    ["empty", ""],
    ["whitespace only", "   "],
    ["incorrect", "x".repeat(CONFIGURED.length)],
    ["a prefix of the configured token", CONFIGURED.slice(0, -1)],
    ["longer than the configured token", `${CONFIGURED}0`],
    ["differently cased", CONFIGURED.toUpperCase()]
  ])("should refuse a token that is %s", (_label, provided) => {
    // Setup
    const token = SetupToken.of(CONFIGURED);

    // Action
    const assert = () => token.assertMatches(provided);

    // Assert
    expect(assert).toThrow(
      new PermissionDeniedError({
        name: "SUPER_ADMIN_INVALID_SETUP_TOKEN",
        message: "The setup token is missing or incorrect."
      })
    );
  });
});

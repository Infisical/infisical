import { RuleViolationError } from "@app/domains/lib/errors";

import { OauthGrantRefusalCode, OauthGrantRefusedError } from "./oauth-grant-refused-error";

describe("OauthGrantRefusedError", () => {
  test("should be a rule violation that carries its OAuth error code", () => {
    // Action
    const error = new OauthGrantRefusedError(OauthGrantRefusalCode.InvalidGrant, "Redirect URI mismatch.");

    // Assert
    expect(error).toBeInstanceOf(RuleViolationError);
    expect(error.code).toBe("invalid_grant");
    expect(error.message).toBe("Redirect URI mismatch.");
  });

  test("should hold the RFC 6749 section 5.2 codes the token endpoint answers with", () => {
    expect(Object.values(OauthGrantRefusalCode)).toEqual([
      "invalid_request",
      "invalid_client",
      "invalid_grant",
      "unauthorized_client",
      "invalid_scope",
      "invalid_target"
    ]);
  });
});

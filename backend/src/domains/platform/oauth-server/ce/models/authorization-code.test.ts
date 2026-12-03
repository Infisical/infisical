import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
import { AuthMethod } from "@app/lib/auth/actor-types";

import { AuthorizationCode, TAuthorizationCodeIssue } from "./authorization-code";
import { OauthGrantRefusalCode, OauthGrantRefusedError } from "./oauth-grant-refused-error";

// The verifier in RFC 7636 appendix B.
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const REDIRECT_URI = "https://app.example.com/callback";

const grant = (overrides: Partial<TAuthorizationCodeIssue> = {}): TAuthorizationCodeIssue => ({
  clientId: "oauth_client_1",
  orgId: randomUUID(),
  userId: randomUUID(),
  authMethod: AuthMethod.EMAIL,
  tokenVersionId: randomUUID(),
  redirectUri: REDIRECT_URI,
  codeChallenge: CHALLENGE,
  codeChallengeMethod: "S256",
  scopes: ["secrets:read"],
  ...overrides
});

const redeem = (
  code: AuthorizationCode,
  overrides: Partial<Parameters<AuthorizationCode["assertRedeemableBy"]>[0]> = {}
) =>
  code.assertRedeemableBy({
    clientId: "oauth_client_1",
    redirectUri: REDIRECT_URI,
    codeVerifier: VERIFIER,
    clientRequiresPkce: true,
    ...overrides
  });

const refusal = (fn: () => void) => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error;
  }
};

describe("AuthorizationCode.issue", () => {
  test("should give every code its own 256-bit random value", () => {
    // Action
    const [first, second] = [AuthorizationCode.issue(grant()), AuthorizationCode.issue(grant())];

    // Assert
    expect(first.code).toMatch(/^[0-9a-f]{64}$/);
    expect(first.code).not.toBe(second.code);
  });

  test("should keep what the consent decided out of the code's own value", () => {
    // Setup
    const input = grant({ resource: "https://app.example.com/api/mcp", issuingRootOrgId: randomUUID() });

    // Action
    const code = AuthorizationCode.issue(input);

    // Assert
    expect(code.toJSON()).toEqual(input);
    expect(code.toJSON()).not.toHaveProperty("code");
  });

  test("should restore under the key it was stored with", () => {
    // Setup
    const issued = AuthorizationCode.issue(grant());

    // Action
    const restored = AuthorizationCode.restore(issued.code, issued.toJSON());

    // Assert
    expect(restored.code).toBe(issued.code);
    expect(restored.scopes).toEqual(["secrets:read"]);
    expect(restored.clientId).toBe("oauth_client_1");
  });

  test("should read a stored code with no scopes as having none", () => {
    // Setup
    const { scopes: _scopes, ...legacy } = grant();

    // Action
    const code = AuthorizationCode.restore("abc", legacy);

    // Assert
    expect(code.scopes).toEqual([]);
  });
});

describe("AuthorizationCode.challengeFor", () => {
  test("should match the RFC 7636 appendix B test vector", () => {
    expect(AuthorizationCode.challengeFor(VERIFIER)).toBe(CHALLENGE);
  });
});

describe("AuthorizationCode.assertRedeemableBy", () => {
  test("should accept the client it was issued to, at the redirect URI it was sent to, with the verifier", () => {
    expect(() => redeem(AuthorizationCode.issue(grant()))).not.toThrow();
  });

  test("should refuse a different client as an invalid grant", () => {
    // Setup
    const code = AuthorizationCode.issue(grant());

    // Action
    const error = refusal(() => redeem(code, { clientId: "oauth_client_2" }));

    // Assert
    expect(error).toBeInstanceOf(OauthGrantRefusedError);
    expect(error).toMatchObject({
      code: OauthGrantRefusalCode.InvalidGrant,
      message: "Authorization code was not issued to this client"
    });
  });

  test.each([
    ["another", "https://app.example.com/other"],
    ["a trailing-slash variant of", "https://app.example.com/callback/"],
    ["no", undefined]
  ])("should refuse %s redirect URI as an invalid grant", (_case, redirectUri) => {
    // Setup
    const code = AuthorizationCode.issue(grant());

    // Action
    const error = refusal(() => redeem(code, { redirectUri }));

    // Assert
    expect(error).toMatchObject({ code: OauthGrantRefusalCode.InvalidGrant, message: "Redirect URI mismatch." });
  });

  test("should not let a loopback redirect URI vary its port as the authorize step does", () => {
    // Setup
    const code = AuthorizationCode.issue(grant({ redirectUri: "http://localhost:3000/callback" }));

    // Action
    const error = refusal(() => redeem(code, { redirectUri: "http://localhost:4000/callback" }));

    // Assert
    expect(error).toMatchObject({ code: OauthGrantRefusalCode.InvalidGrant });
  });

  test("should refuse a missing verifier when the code carries a challenge", () => {
    // Setup
    const code = AuthorizationCode.issue(grant());

    // Action
    const error = refusal(() => redeem(code, { codeVerifier: undefined }));

    // Assert
    expect(error).toBeInstanceOf(RuleViolationError);
    expect(error).not.toBeInstanceOf(OauthGrantRefusedError);
    expect(error).toMatchObject({ message: "Missing PKCE code_verifier" });
  });

  test.each([
    ["too short", "a".repeat(42)],
    ["too long", "a".repeat(129)],
    ["with a character outside the unreserved set", `${"a".repeat(42)}!`]
  ])("should refuse a verifier %s", (_case, codeVerifier) => {
    // Setup
    const code = AuthorizationCode.issue(grant());

    // Action
    const error = refusal(() => redeem(code, { codeVerifier }));

    // Assert
    expect(error).toBeInstanceOf(RuleViolationError);
    expect(error).toMatchObject({
      message: "Invalid PKCE code_verifier: must be 43-128 characters using only [A-Za-z0-9-._~]"
    });
  });

  test("should refuse a well-formed verifier that does not answer the challenge as an invalid grant", () => {
    // Setup
    const code = AuthorizationCode.issue(grant());

    // Action
    const error = refusal(() => redeem(code, { codeVerifier: "b".repeat(43) }));

    // Assert
    expect(error).toBeInstanceOf(OauthGrantRefusedError);
    expect(error).toMatchObject({ code: OauthGrantRefusalCode.InvalidGrant, message: "PKCE challenge mismatch." });
  });

  test("should accept a code with no challenge for a client that does not require PKCE, ignoring any verifier", () => {
    // Setup
    const code = AuthorizationCode.issue(grant({ codeChallenge: undefined, codeChallengeMethod: undefined }));

    // Assert
    expect(() => redeem(code, { clientRequiresPkce: false, codeVerifier: undefined })).not.toThrow();
    expect(() => redeem(code, { clientRequiresPkce: false })).not.toThrow();
  });

  test("should refuse a code with no challenge for a client that requires PKCE", () => {
    // Setup
    const code = AuthorizationCode.issue(grant({ codeChallenge: undefined, codeChallengeMethod: undefined }));

    // Action
    const error = refusal(() => redeem(code));

    // Assert
    expect(error).toBeInstanceOf(RuleViolationError);
    expect(error).toMatchObject({ message: "This OAuth client requires PKCE" });
  });

  test("should check whose code it is before where it was sent, and where before the verifier", () => {
    // Setup
    const code = AuthorizationCode.issue(grant());

    // Action
    const wrongClient = refusal(() =>
      redeem(code, { clientId: "oauth_client_2", redirectUri: "https://x.example.com", codeVerifier: undefined })
    );
    const wrongRedirect = refusal(() =>
      redeem(code, { redirectUri: "https://x.example.com", codeVerifier: undefined })
    );

    // Assert
    expect(wrongClient).toMatchObject({ message: "Authorization code was not issued to this client" });
    expect(wrongRedirect).toMatchObject({ message: "Redirect URI mismatch." });
  });
});

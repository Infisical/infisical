import { randomUUID } from "node:crypto";

import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { AuthMethod, AuthTokenType, MfaMethod } from "@app/lib/auth/actor-types";
import { OauthDelegationMode } from "@app/lib/auth/oauth";

import { AuthorizationCode } from "./authorization-code";
import { DelegatedGrant } from "./delegated-grant";

const refreshToken = (overrides: Partial<Parameters<typeof DelegatedGrant.fromRefreshToken>[0]> = {}) => ({
  authTokenType: AuthTokenType.REFRESH_TOKEN as const,
  authMethod: AuthMethod.EMAIL,
  userId: randomUUID(),
  tokenVersionId: randomUUID(),
  refreshVersion: 1,
  organizationId: randomUUID(),
  oauthClientId: "oauth_client_1",
  scopes: ["secrets:read"],
  ...overrides
});

describe("DelegatedGrant.fromAuthorizationCode", () => {
  test("should carry what the user consented to into the token claims", () => {
    // Setup
    const userId = randomUUID();
    const orgId = randomUUID();
    const code = AuthorizationCode.restore("code", {
      clientId: "oauth_client_1",
      orgId,
      userId,
      authMethod: AuthMethod.EMAIL,
      isMfaVerified: true,
      mfaMethod: MfaMethod.TOTP,
      tokenVersionId: randomUUID(),
      redirectUri: "https://app.example.com/callback",
      scopes: ["secrets:read", "secrets:describe"],
      resource: "https://app.example.com/api/mcp"
    });

    // Action
    const grant = DelegatedGrant.fromAuthorizationCode(code);

    // Assert
    expect(grant.scope).toBe("secrets:read secrets:describe");
    expect(grant.claimsFor({ clientId: "oauth_client_1", sessionId: "session-id" })).toEqual({
      oauthClientId: "oauth_client_1",
      authMethod: AuthMethod.EMAIL,
      userId,
      tokenVersionId: "session-id",
      organizationId: orgId,
      issuingRootOrgId: undefined,
      isMfaVerified: true,
      mfaMethod: MfaMethod.TOTP,
      resource: "https://app.example.com/api/mcp",
      scopes: ["secrets:read", "secrets:describe"]
    });
  });
});

describe("DelegatedGrant.fromRefreshToken", () => {
  test("should carry the granted scopes and the resource signed as aud forward", () => {
    // Setup
    const decoded = { ...refreshToken(), aud: "https://app.example.com/api/mcp" };

    // Action
    const grant = DelegatedGrant.fromRefreshToken(decoded, "oauth_client_1");

    // Assert
    expect(grant.resource).toBe("https://app.example.com/api/mcp");
    expect(grant.claimsFor({ clientId: "oauth_client_1", sessionId: "session-id" })).toMatchObject({
      organizationId: decoded.organizationId,
      scopes: ["secrets:read"]
    });
  });

  test("should grant no scopes and no resource when the token carries neither", () => {
    // Action
    const grant = DelegatedGrant.fromRefreshToken(refreshToken({ scopes: undefined }), "oauth_client_1");

    // Assert
    expect(grant.scopes).toEqual([]);
    expect(grant.resource).toBeUndefined();
  });

  test("should refuse a token issued to another client", () => {
    // Action
    const result = () => DelegatedGrant.fromRefreshToken(refreshToken(), "oauth_client_2");

    // Assert
    expect(result).toThrow(new AuthenticationRefusedError({ message: "Refresh token was not issued to this client" }));
  });

  test("should refuse a token that names no org", () => {
    // Action
    const result = () => DelegatedGrant.fromRefreshToken(refreshToken({ organizationId: undefined }), "oauth_client_1");

    // Assert
    expect(result).toThrow(new AuthenticationRefusedError({ message: "Invalid refresh token" }));
  });
});

describe("DelegatedGrant.fromTokenExchange", () => {
  test.each([
    { idpSatisfiesMfa: true, isMfaVerified: true },
    { idpSatisfiesMfa: false, isMfaVerified: undefined }
  ])(
    "should delegate the user's own permissions as an OIDC sign-in when the IdP satisfies MFA is $idpSatisfiesMfa",
    ({ idpSatisfiesMfa, isMfaVerified }) => {
      // Setup
      const orgId = randomUUID();

      // Action
      const claims = DelegatedGrant.fromTokenExchange({ userId: "user-id", orgId, idpSatisfiesMfa }).claimsFor({
        clientId: "oauth_client_1",
        sessionId: "session-id"
      });

      // Assert
      expect(claims).toMatchObject({
        authMethod: AuthMethod.OIDC,
        organizationId: orgId,
        issuingRootOrgId: orgId,
        isMfaVerified,
        delegation: OauthDelegationMode.Full
      });
      expect(claims).not.toHaveProperty("scopes");
    }
  );
});

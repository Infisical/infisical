import { ReadFrom } from "@app/domains/lib/data-access";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { OauthGrantType } from "@app/lib/auth/oauth";
import { crypto } from "@app/lib/crypto/cryptography";

import { OauthAuthorizationResource } from "../../models/oauth-authorization";
import { OauthGrantRefusalCode, OauthGrantRefusedError } from "../../models/oauth-grant-refused-error";
import {
  arrangeOauthFlow,
  CODE_VERIFIER,
  decodeToken,
  MCP_OFF_MESSAGE,
  MCP_RESOURCE,
  PUBLIC_CLIENT_ID,
  REDIRECT_URI
} from "../../testing/oauth-flow-fixture";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterAll(() => {
  delete process.env.FIPS_ENABLED;
});

describe("OauthTokenService.redeemAuthorizationCode", () => {
  test("should redeem a code once", async () => {
    // Setup
    const { oauthAuthorizationService, oauthTokenService, consent, codeFrom, client, clientSecret } =
      await arrangeOauthFlow();
    const { callbackUrl } = await oauthAuthorizationService.authorizeConsent(consent());
    const redeem = () =>
      oauthTokenService.redeemAuthorizationCode({
        clientId: client.clientId,
        clientSecret,
        code: codeFrom(callbackUrl),
        redirectUri: REDIRECT_URI
      });

    // Action
    await redeem();
    const again = redeem();

    // Assert
    await expect(again).rejects.toThrow(
      new AuthenticationRefusedError({ message: "Invalid or expired authorization code" })
    );
  });

  test("should refuse a client that presents the wrong secret, without spending the code", async () => {
    // Setup
    const { oauthAuthorizationService, oauthTokenService, consent, codeFrom, client, clientSecret } =
      await arrangeOauthFlow();
    const { callbackUrl } = await oauthAuthorizationService.authorizeConsent(consent());
    const code = codeFrom(callbackUrl);

    // Action
    const wrong = oauthTokenService.redeemAuthorizationCode({
      clientId: client.clientId,
      clientSecret: "not-the-secret",
      code,
      redirectUri: REDIRECT_URI
    });
    await expect(wrong).rejects.toThrow(
      new OauthGrantRefusedError(OauthGrantRefusalCode.InvalidClient, "Invalid OAuth client credentials.")
    );
    const right = await oauthTokenService.redeemAuthorizationCode({
      clientId: client.clientId,
      clientSecret,
      code,
      redirectUri: REDIRECT_URI
    });

    // Assert
    expect(right.accessToken).toBeTruthy();
  });

  test("should let a public client redeem with its ID and verifier alone, for an hour-long access token", async () => {
    // Setup
    const { oauthAuthorizationService, oauthTokenService, publicConsent, codeFrom } = await arrangeOauthFlow();
    const { callbackUrl } = await oauthAuthorizationService.authorizeConsent(publicConsent());

    // Action
    const tokens = await oauthTokenService.redeemAuthorizationCode({
      clientId: PUBLIC_CLIENT_ID,
      code: codeFrom(callbackUrl),
      redirectUri: REDIRECT_URI,
      codeVerifier: CODE_VERIFIER
    });

    // Assert
    expect(tokens.expiresIn).toBe(3600);
    expect(tokens.refreshToken).toBeTruthy();
    expect(decodeToken(tokens.accessToken)).toMatchObject({ oauthClientId: PUBLIC_CLIENT_ID, aud: MCP_RESOURCE });
  });

  // A code outlives the consent that issued it.
  test("should refuse a code issued before MCP access was turned off as an invalid grant", async () => {
    // Setup
    const { oauthAuthorizationService, oauthTokenService, publicConsent, codeFrom, settings } =
      await arrangeOauthFlow();
    const { callbackUrl } = await oauthAuthorizationService.authorizeConsent(publicConsent());
    settings.mcpEnabled = false;

    // Action
    const result = oauthTokenService.redeemAuthorizationCode({
      clientId: PUBLIC_CLIENT_ID,
      code: codeFrom(callbackUrl),
      redirectUri: REDIRECT_URI,
      codeVerifier: CODE_VERIFIER
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(OauthGrantRefusedError);
    await expect(result).rejects.toMatchObject({ code: OauthGrantRefusalCode.InvalidGrant, message: MCP_OFF_MESSAGE });
  });

  test("should cap the access token at the org's session length", async () => {
    // Setup
    const { oauthAuthorizationService, oauthTokenService, consent, codeFrom, client, clientSecret } =
      await arrangeOauthFlow({
        userTokenExpiration: "5m"
      });
    const { callbackUrl } = await oauthAuthorizationService.authorizeConsent(consent());

    // Action
    const tokens = await oauthTokenService.redeemAuthorizationCode({
      clientId: client.clientId,
      clientSecret,
      code: codeFrom(callbackUrl),
      redirectUri: REDIRECT_URI
    });

    // Assert
    expect(tokens.expiresIn).toBe(300);
  });
});

describe("OauthTokenService.refreshTokens", () => {
  const issue = async () => {
    const context = await arrangeOauthFlow();
    const { callbackUrl } = await context.oauthAuthorizationService.authorizeConsent(
      context.consent({ scope: "secrets:describe", resource: MCP_RESOURCE })
    );
    const tokens = await context.oauthTokenService.redeemAuthorizationCode({
      clientId: context.client.clientId,
      clientSecret: context.clientSecret,
      code: context.codeFrom(callbackUrl),
      redirectUri: REDIRECT_URI
    });
    return { ...context, tokens };
  };

  test("should rotate the refresh token and carry the consented scopes and resource forward", async () => {
    // Setup
    const { oauthTokenService, client, clientSecret, tokens } = await issue();

    // Action
    const refreshed = await oauthTokenService.refreshTokens({
      clientId: client.clientId,
      clientSecret,
      refreshToken: tokens.refreshToken as string
    });

    // Assert
    expect(refreshed.scope).toBe("secrets:describe");
    expect(refreshed.refreshToken).toBeTruthy();
    expect(refreshed.refreshToken).not.toBe(tokens.refreshToken);
    expect(decodeToken(refreshed.accessToken)).toMatchObject({ scopes: ["secrets:describe"], aud: MCP_RESOURCE });
    expect(decodeToken(refreshed.refreshToken as string).refreshVersion).toBe(
      Number(decodeToken(tokens.refreshToken as string).refreshVersion) + 1
    );
  });

  test("should refuse a refresh token issued to another client", async () => {
    // Setup
    const { oauthTokenService, oauthClientService, adminActor, tokens } = await issue();
    const { client: other, clientSecret: otherSecret } = await oauthClientService.createClient({
      actor: adminActor,
      name: "Other Agent",
      grantTypes: [OauthGrantType.AuthorizationCode, OauthGrantType.RefreshToken],
      redirectUris: [REDIRECT_URI]
    });

    // Action
    const result = oauthTokenService.refreshTokens({
      clientId: other.clientId,
      clientSecret: otherSecret,
      refreshToken: tokens.refreshToken as string
    });

    // Assert
    await expect(result).rejects.toThrow(
      new AuthenticationRefusedError({ message: "Refresh token was not issued to this client" })
    );
  });

  test("should refuse a client that is not registered for the refresh grant", async () => {
    // Setup
    const { oauthTokenService, oauthClientService, adminActor, tokens } = await issue();
    const { client: noRefresh, clientSecret } = await oauthClientService.createClient({
      actor: adminActor,
      name: "Codes Only",
      grantTypes: [OauthGrantType.AuthorizationCode],
      redirectUris: [REDIRECT_URI]
    });

    // Action
    const result = oauthTokenService.refreshTokens({
      clientId: noRefresh.clientId,
      clientSecret,
      refreshToken: tokens.refreshToken as string
    });

    // Assert
    await expect(result).rejects.toMatchObject({ code: OauthGrantRefusalCode.UnauthorizedClient });
  });
});

describe("OauthTokenService recording MCP connections", () => {
  const recordedFor = async (context: Awaited<ReturnType<typeof arrangeOauthFlow>>, orgId = context.org.id) =>
    (
      await context.oauthAuthorizationStore.findByOrg({
        orgId,
        resource: OauthAuthorizationResource.Mcp,
        offset: 0,
        limit: 100
      })
    ).authorizations;

  // A session issued before oauth_authorizations existed, with a refresh token bound to the MCP server or not.
  const legacyRefreshToken = async (
    context: Awaited<ReturnType<typeof arrangeOauthFlow>>,
    { oauthClientId, resource }: { oauthClientId: string; resource?: string }
  ) => {
    const session = await context.sessionService.createSession({
      userId: context.user.id,
      ip: "203.0.113.1",
      userAgent: `Infisical OAuth - ${oauthClientId}`
    });
    const { refreshToken } = context.sessionService.issueDelegatedTokens({
      claims: {
        oauthClientId,
        authMethod: AuthMethod.EMAIL,
        userId: context.user.id,
        tokenVersionId: session.id,
        organizationId: context.org.id,
        scopes: ["secrets:describe"],
        resource
      },
      access: { version: session.accessVersion, expiresIn: 600 },
      refresh: { version: session.refreshVersion, expiresIn: "1d" }
    });
    return { session, refreshToken: refreshToken as string };
  };

  test("should record nothing more when an MCP code is exchanged, since its consent already did", async () => {
    // Setup
    const context = await arrangeOauthFlow();
    const { oauthAuthorizationService, oauthTokenService, publicConsent, codeFrom } = context;
    const { callbackUrl } = await oauthAuthorizationService.authorizeConsent(publicConsent());

    // Action
    await oauthTokenService.redeemAuthorizationCode({
      clientId: PUBLIC_CLIENT_ID,
      code: codeFrom(callbackUrl),
      redirectUri: REDIRECT_URI,
      codeVerifier: CODE_VERIFIER
    });

    // Assert
    expect(await recordedFor(context)).toHaveLength(1);
  });

  // Consent may have created the session moments ago, and a replica that hasn't caught up would end the sign-in.
  test("should read a code's session from the primary", async () => {
    // Setup
    const { oauthAuthorizationService, oauthTokenService, publicConsent, codeFrom, sessionService, user } =
      await arrangeOauthFlow();
    const { callbackUrl } = await oauthAuthorizationService.authorizeConsent(publicConsent());
    const findSession = vi.spyOn(sessionService, "findSession");

    // Action
    await oauthTokenService.redeemAuthorizationCode({
      clientId: PUBLIC_CLIENT_ID,
      code: codeFrom(callbackUrl),
      redirectUri: REDIRECT_URI,
      codeVerifier: CODE_VERIFIER
    });

    // Assert
    expect(findSession).toHaveBeenCalledWith(
      { id: expect.any(String) as unknown, userId: user.id },
      { readFrom: ReadFrom.Primary }
    );
  });

  test("should record a connection made before connections were recorded at its next refresh, named after its host", async () => {
    // Setup
    const context = await arrangeOauthFlow();
    const { session, refreshToken } = await legacyRefreshToken(context, {
      oauthClientId: PUBLIC_CLIENT_ID,
      resource: MCP_RESOURCE
    });

    // Action
    await context.oauthTokenService.refreshTokens({ clientId: PUBLIC_CLIENT_ID, refreshToken });

    // Assert
    expect(await recordedFor(context)).toEqual([
      expect.objectContaining({ id: session.id, clientName: "claude.example.com", scopes: ["secrets:describe"] })
    ]);
  });

  test("should record an org's own application at its next refresh, named after the application", async () => {
    // Setup
    const context = await arrangeOauthFlow();
    const { session, refreshToken } = await legacyRefreshToken(context, {
      oauthClientId: context.client.clientId,
      resource: MCP_RESOURCE
    });

    // Action
    const tokens = await context.oauthTokenService.refreshTokens({
      clientId: context.client.clientId,
      clientSecret: context.clientSecret,
      refreshToken
    });

    // Assert
    expect(tokens.accessToken).toBeTruthy();
    expect(await recordedFor(context)).toEqual([
      expect.objectContaining({ id: session.id, clientName: "Acme Agent", scopes: ["secrets:describe"] })
    ]);
  });

  test("should record nothing when a REST API token is refreshed", async () => {
    // Setup
    const context = await arrangeOauthFlow();
    const { refreshToken } = await legacyRefreshToken(context, { oauthClientId: context.client.clientId });

    // Action
    await context.oauthTokenService.refreshTokens({
      clientId: context.client.clientId,
      clientSecret: context.clientSecret,
      refreshToken
    });

    // Assert
    expect(await recordedFor(context)).toEqual([]);
  });

  // The session or org was deleted between reading the token and recording its connection.
  test("should refuse a refresh whose connection can no longer be recorded, so the client signs in again", async () => {
    // Setup
    const context = await arrangeOauthFlow();
    const { refreshToken } = await legacyRefreshToken(context, {
      oauthClientId: PUBLIC_CLIENT_ID,
      resource: MCP_RESOURCE
    });
    vi.spyOn(context.oauthAuthorizationStore, "insertIfMissing").mockResolvedValue(false);

    // Action
    const result = context.oauthTokenService.refreshTokens({ clientId: PUBLIC_CLIENT_ID, refreshToken });

    // Assert
    await expect(result).rejects.toThrow(
      new AuthenticationRefusedError({
        name: "InvalidToken",
        message: "This session is no longer valid. Sign in again."
      })
    );
    await expect(result).rejects.toMatchObject({ name: "InvalidToken" });
  });
});

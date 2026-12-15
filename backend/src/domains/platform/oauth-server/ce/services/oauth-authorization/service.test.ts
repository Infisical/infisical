import { AuthenticationRefusedError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { MfaMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { OauthAuthorizationResource } from "../../models/oauth-authorization";
import { buildOauthServer } from "../../testing/build-oauth-server";
import {
  arrangeOauthFlow,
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

describe("OauthAuthorizationService.getAuthorizeInfo", () => {
  test("should describe a registered client and the scopes it asks for", async () => {
    // Setup
    const { oauthAuthorizationService, client } = await arrangeOauthFlow();

    // Action
    const info = await oauthAuthorizationService.getAuthorizeInfo({
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      scope: "secrets:describe",
      resource: MCP_RESOURCE
    });

    // Assert
    expect(info).toMatchObject({ clientName: "Acme Agent", clientDescription: null, publicClientHost: null });
    expect(info.requestedScopes.map(({ scope }) => scope)).toEqual(["secrets:describe"]);
  });

  test("should describe a public client from its metadata document, naming the host it came from", async () => {
    // Setup
    const { oauthAuthorizationService, clientMetadataDocumentClient } = await arrangeOauthFlow();

    // Action
    const info = await oauthAuthorizationService.getAuthorizeInfo({
      clientId: PUBLIC_CLIENT_ID,
      redirectUri: REDIRECT_URI,
      scope: "secrets:describe",
      resource: MCP_RESOURCE
    });

    // Assert
    expect(info).toMatchObject({ clientName: "Claude", publicClientHost: "claude.example.com", requirePkce: true });
    expect(clientMetadataDocumentClient.fetched).toEqual([PUBLIC_CLIENT_ID]);
  });

  test("should refuse a redirect URI the client did not register", async () => {
    // Setup
    const { oauthAuthorizationService, client } = await arrangeOauthFlow();

    // Action
    const result = oauthAuthorizationService.getAuthorizeInfo({
      clientId: client.clientId,
      redirectUri: "https://evil.example.com/callback"
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Redirect URI is not registered for this OAuth client" })
    );
  });

  test("should refuse an unknown client", async () => {
    // Setup
    const { oauthAuthorizationService } = await arrangeOauthFlow();

    // Action
    const result = oauthAuthorizationService.getAuthorizeInfo({ clientId: "oauth_missing", redirectUri: REDIRECT_URI });

    // Assert
    await expect(result).rejects.toThrow(new AuthenticationRefusedError({ message: "OAuth client not found" }));
  });

  test("should refuse a registered application's consent page before sign-in when MCP access is off, without naming the organization", async () => {
    // Setup
    const { oauthAuthorizationService, client } = await arrangeOauthFlow({ mcpEnabled: false });

    // Action
    const result = oauthAuthorizationService.getAuthorizeInfo({
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      scope: "secrets:describe",
      resource: MCP_RESOURCE
    });

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({
        message:
          "MCP access is turned off for the organization this application belongs to. An organization admin can turn it back on in Organization Settings."
      })
    );
  });
});

describe("OauthAuthorizationService.assertAuthorizationRedirect", () => {
  test("should refuse a request without the PKCE challenge the client requires", async () => {
    // Setup
    const { oauthAuthorizationService } = await arrangeOauthFlow();
    const request = {
      clientId: PUBLIC_CLIENT_ID,
      redirectUri: REDIRECT_URI,
      scope: "secrets:describe",
      resource: MCP_RESOURCE
    };

    // Action
    const missing = oauthAuthorizationService.assertAuthorizationRedirect(request);
    const supplied = oauthAuthorizationService.assertAuthorizationRedirect({ ...request, codeChallenge: "challenge" });

    // Assert
    await expect(missing).rejects.toThrow("This OAuth client requires PKCE (code_challenge is missing)");
    await expect(supplied).resolves.toBeUndefined();
  });
});

describe("OauthAuthorizationService.authorizeConsent", () => {
  test("should send a code to the redirect URI that redeems for tokens carrying what the user consented to", async () => {
    // Setup
    const { oauthAuthorizationService, oauthTokenService, consent, codeFrom, client, clientSecret, org, user } =
      await arrangeOauthFlow();

    // Action
    const result = await oauthAuthorizationService.authorizeConsent(
      consent({ scope: "secrets:describe", resource: MCP_RESOURCE, state: "xyz" })
    );
    const tokens = await oauthTokenService.redeemAuthorizationCode({
      clientId: client.clientId,
      clientSecret,
      code: codeFrom(result.callbackUrl),
      redirectUri: REDIRECT_URI
    });

    // Assert
    expect(result).toMatchObject({
      clientName: "Acme Agent",
      orgId: org.id,
      scopes: ["secrets:describe"],
      resource: MCP_RESOURCE
    });
    expect(new URL(result.callbackUrl).searchParams.get("state")).toBe("xyz");
    expect(tokens).toMatchObject({ expiresIn: 600, scope: "secrets:describe" });
    expect(decodeToken(tokens.accessToken)).toMatchObject({
      oauthClientId: client.clientId,
      userId: user.id,
      organizationId: org.id,
      scopes: ["secrets:describe"],
      aud: MCP_RESOURCE
    });
    expect(decodeToken(tokens.refreshToken as string)).toMatchObject({
      oauthClientId: client.clientId,
      aud: MCP_RESOURCE
    });
  });

  test("should refuse consent to the MCP server while MCP access is off, issuing no code", async () => {
    // Setup
    const { oauthAuthorizationService, consent, sessionStore, user } = await arrangeOauthFlow({ mcpEnabled: false });

    // Action
    const result = oauthAuthorizationService.authorizeConsent(
      consent({ scope: "secrets:describe", resource: MCP_RESOURCE })
    );

    // Assert
    await expect(result).rejects.toThrow(new PermissionDeniedError({ message: MCP_OFF_MESSAGE }));
    expect(await sessionStore.listByUser(user.id)).toEqual([]);
  });

  test("should accept consent that does not ask for the MCP server while MCP access is off", async () => {
    // Setup
    const { oauthAuthorizationService, consent, codeFrom } = await arrangeOauthFlow({ mcpEnabled: false });

    // Action
    const { callbackUrl, resource } = await oauthAuthorizationService.authorizeConsent(consent());

    // Assert
    expect(codeFrom(callbackUrl)).toBeTruthy();
    expect(resource).toBeUndefined();
  });

  test("should refuse a user with no standing in the client's org", async () => {
    // Setup
    const { oauthAuthorizationService, consent, userStore } = await arrangeOauthFlow();
    const outsider = userStore.add();

    // Action
    const result = oauthAuthorizationService.authorizeConsent(consent({ userId: outsider.id }));

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  // The consent endpoint also accepts the token issued right after the password, before MFA.
  test("should refuse a session that has not completed the MFA the org requires", async () => {
    // Setup
    const { oauthAuthorizationService, consent } = await arrangeOauthFlow({ enforceMfa: true });

    // Action
    const unverified = oauthAuthorizationService.authorizeConsent(consent());
    const verified = await oauthAuthorizationService.authorizeConsent(
      consent({ isMfaVerified: true, mfaMethod: MfaMethod.EMAIL })
    );

    // Assert
    await expect(unverified).rejects.toThrow(
      new AuthenticationRefusedError({
        message: "Multi-factor authentication is required before authorizing this application"
      })
    );
    expect(verified.callbackUrl).toContain("code=");
  });

  test("should grant a public client the org the user consented from", async () => {
    // Setup
    const { oauthAuthorizationService, publicConsent, org } = await arrangeOauthFlow();

    // Action
    const result = await oauthAuthorizationService.authorizeConsent(publicConsent());

    // Assert
    expect(result).toMatchObject({ clientName: "Claude", orgId: org.id, resource: MCP_RESOURCE });
  });
});

describe("OauthAuthorizationService.getServerUrls", () => {
  test("should name the issuer and the MCP resource on SITE_URL", async () => {
    // Setup
    const { oauthAuthorizationService } = await arrangeOauthFlow();

    // Action
    const urls = oauthAuthorizationService.getServerUrls();

    // Assert
    expect(urls).toEqual({
      issuer: "https://app.example.com/api/v1/oauth",
      mcpResource: MCP_RESOURCE,
      siteMcpResource: MCP_RESOURCE
    });
  });

  test("should refuse when SITE_URL is not set", () => {
    // Setup
    const { oauthAuthorizationService } = buildOauthServer({ config: { siteUrl: undefined } });

    // Action
    const read = () => oauthAuthorizationService.getServerUrls();

    // Assert
    expect(read).toThrow(RuleViolationError);
  });
});

describe("OauthAuthorizationService recording MCP connections", () => {
  const recordedFor = async (context: Awaited<ReturnType<typeof arrangeOauthFlow>>, orgId = context.org.id) =>
    (
      await context.oauthAuthorizationStore.findByOrg({
        orgId,
        resource: OauthAuthorizationResource.Mcp,
        offset: 0,
        limit: 100
      })
    ).authorizations;

  test("should give every MCP consent its own session, recorded as a connection with it", async () => {
    // Setup
    const context = await arrangeOauthFlow();
    const { oauthAuthorizationService, publicConsent, sessionStore, user, org } = context;

    // Action
    await oauthAuthorizationService.authorizeConsent(publicConsent());
    await oauthAuthorizationService.authorizeConsent(publicConsent({ scope: "secrets:read" }));

    // Assert
    const sessions = await sessionStore.listByUser(user.id);
    const recorded = await recordedFor(context);
    expect(sessions).toHaveLength(2);
    expect(recorded.map(({ id }) => id).sort()).toEqual(sessions.map(({ id }) => id).sort());
    expect(recorded.map(({ scopes }) => scopes).sort()).toEqual([["secrets:describe"], ["secrets:read"]]);
    expect(recorded[0]).toMatchObject({ clientName: "Claude", userId: user.id });
    expect(
      await context.oauthAuthorizationStore.findOneInOrg({
        orgId: org.id,
        sessionId: sessions[0].id,
        resource: OauthAuthorizationResource.Mcp
      })
    ).not.toBeNull();
  });

  test("should let a REST consent to an org's own application reuse its session, but never an MCP one", async () => {
    // Setup
    const context = await arrangeOauthFlow();
    const { oauthAuthorizationService, consent, sessionStore, user } = context;
    await oauthAuthorizationService.authorizeConsent(consent({ scope: "secrets:describe", resource: MCP_RESOURCE }));
    const [mcpSession] = await sessionStore.listByUser(user.id);

    // Action
    await oauthAuthorizationService.authorizeConsent(consent());
    await oauthAuthorizationService.authorizeConsent(consent());

    // Assert
    const sessions = await sessionStore.listByUser(user.id);
    expect(sessions).toHaveLength(2);
    expect((await recordedFor(context)).map(({ id }) => id)).toEqual([mcpSession.id]);
  });

  test("should reuse a REST session that comes after more than a page of the device's MCP sessions", async () => {
    // Setup
    const context = await arrangeOauthFlow();
    const { oauthAuthorizationService, consent, sessionStore, user } = context;
    await oauthAuthorizationService.authorizeConsent(consent());
    const lastId = "ffffffff-ffff-4fff-bfff-ffffffffffff";
    sessionStore.restore((sessionStore.snapshot() as { id: string }[]).map((row) => ({ ...row, id: lastId })));
    await Array.from({ length: 101 }).reduce<Promise<unknown>>(
      (previous) =>
        previous.then(() =>
          oauthAuthorizationService.authorizeConsent(consent({ scope: "secrets:describe", resource: MCP_RESOURCE }))
        ),
      Promise.resolve()
    );

    // Action
    await oauthAuthorizationService.authorizeConsent(consent());

    // Assert
    const sessions = await sessionStore.listByUser(user.id);
    expect(sessions).toHaveLength(102);
    expect(sessions.filter(({ id }) => id === lastId)).toHaveLength(1);
  });
});

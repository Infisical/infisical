import { OrgMembershipStatus } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import {
  AuthenticationRefusedError,
  EntityNotFoundError,
  ExternalSystemError,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";
import { OrgPermissionActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import { actorContext, userPrincipal } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { UserAliasType } from "@app/domains/platform/user-accounts/ce/module";
import { TEST_AUTH_SECRET } from "@app/domains/platform/user-accounts/ce/testing/build-user-accounts";
import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";
import { computePkceChallenge, OauthDelegationMode, OauthGrantType } from "@app/lib/auth/oauth";
import { crypto } from "@app/lib/crypto/cryptography";

import { OauthAuthorization, OauthAuthorizationResource } from "../../models/oauth-authorization";
import { OauthGrantRefusalCode, OauthGrantRefusedError } from "../../models/oauth-grant-refused-error";
import { OauthIssuanceFailedError } from "../../models/oauth-issuance-failed-error";
import { buildOauthServer } from "../../testing/build-oauth-server";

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

const MCP_RESOURCE = "https://app.example.com/api/mcp";
const REDIRECT_URI = "https://agent.example.com/callback";
const PUBLIC_CLIENT_ID = "https://claude.example.com/oauth/metadata.json";
const CODE_VERIFIER = "a".repeat(43);
const MCP_OFF_MESSAGE =
  "MCP access is turned off for the organization Acme Corp. An organization admin can turn it back on in Organization Settings.";

const decode = (token: string) => crypto.jwt().verify(token, TEST_AUTH_SECRET) as Record<string, unknown>;

const arrange = async ({
  mcpEnabled = true,
  enforceMfa = false,
  userTokenExpiration = null
}: { mcpEnabled?: boolean; enforceMfa?: boolean; userTokenExpiration?: string | null } = {}) => {
  const server = buildOauthServer();
  const { org, settings } = server.addOrg({ mcpEnabled, enforceMfa, userTokenExpiration });
  const admin = server.userStore.add();
  await server.addMember(org.id, admin.id, { role: "admin" });
  const user = server.userStore.add();
  await server.addMember(org.id, user.id);
  const adminActor = actorContext({ principal: userPrincipal({ id: admin.id }), org });

  const { client, clientSecret } = await server.oauthClientService.createClient({
    actor: adminActor,
    name: "Acme Agent",
    grantTypes: [OauthGrantType.AuthorizationCode, OauthGrantType.RefreshToken],
    redirectUris: [REDIRECT_URI],
    accessTokenTTL: 600
  });
  server.clientMetadataDocumentClient.publish({
    clientId: PUBLIC_CLIENT_ID,
    name: "Claude",
    redirectUris: [REDIRECT_URI]
  });

  const consent = (
    overrides: Partial<Parameters<typeof server.oauthAuthorizationService.authorizeConsent>[0]> = {}
  ) => ({
    clientId: client.clientId,
    redirectUri: REDIRECT_URI,
    orgId: org.id,
    userId: user.id,
    authMethod: AuthMethod.EMAIL,
    ip: "203.0.113.1",
    ...overrides
  });

  const publicConsent = (
    overrides: Partial<Parameters<typeof server.oauthAuthorizationService.authorizeConsent>[0]> = {}
  ) =>
    consent({
      clientId: PUBLIC_CLIENT_ID,
      codeChallenge: computePkceChallenge(CODE_VERIFIER),
      codeChallengeMethod: "S256",
      scope: "secrets:describe",
      resource: MCP_RESOURCE,
      ...overrides
    });

  const codeFrom = (callbackUrl: string) => new URL(callbackUrl).searchParams.get("code") as string;

  return { ...server, org, settings, admin, adminActor, user, client, clientSecret, consent, publicConsent, codeFrom };
};

describe("OauthAuthorizationService.getAuthorizeInfo", () => {
  test("should describe a registered client and the scopes it asks for", async () => {
    // Setup
    const { oauthAuthorizationService, client } = await arrange();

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
    const { oauthAuthorizationService, clientMetadataDocumentClient } = await arrange();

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
    const { oauthAuthorizationService, client } = await arrange();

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
    const { oauthAuthorizationService } = await arrange();

    // Action
    const result = oauthAuthorizationService.getAuthorizeInfo({ clientId: "oauth_missing", redirectUri: REDIRECT_URI });

    // Assert
    await expect(result).rejects.toThrow(new AuthenticationRefusedError({ message: "OAuth client not found" }));
  });

  test("should refuse a registered application's consent page before sign-in when MCP access is off, without naming the organization", async () => {
    // Setup
    const { oauthAuthorizationService, client } = await arrange({ mcpEnabled: false });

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
    const { oauthAuthorizationService } = await arrange();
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
    const { oauthAuthorizationService, consent, codeFrom, client, clientSecret, org, user } = await arrange();

    // Action
    const result = await oauthAuthorizationService.authorizeConsent(
      consent({ scope: "secrets:describe", resource: MCP_RESOURCE, state: "xyz" })
    );
    const tokens = await oauthAuthorizationService.redeemAuthorizationCode({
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
    expect(decode(tokens.accessToken)).toMatchObject({
      oauthClientId: client.clientId,
      userId: user.id,
      organizationId: org.id,
      scopes: ["secrets:describe"],
      aud: MCP_RESOURCE
    });
    expect(decode(tokens.refreshToken as string)).toMatchObject({ oauthClientId: client.clientId, aud: MCP_RESOURCE });
  });

  test("should refuse consent to the MCP server while MCP access is off, issuing no code", async () => {
    // Setup
    const { oauthAuthorizationService, consent, sessionStore, user } = await arrange({ mcpEnabled: false });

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
    const { oauthAuthorizationService, consent, codeFrom } = await arrange({ mcpEnabled: false });

    // Action
    const { callbackUrl, resource } = await oauthAuthorizationService.authorizeConsent(consent());

    // Assert
    expect(codeFrom(callbackUrl)).toBeTruthy();
    expect(resource).toBeUndefined();
  });

  test("should refuse a user with no standing in the client's org", async () => {
    // Setup
    const { oauthAuthorizationService, consent, userStore } = await arrange();
    const outsider = userStore.add();

    // Action
    const result = oauthAuthorizationService.authorizeConsent(consent({ userId: outsider.id }));

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  // The consent endpoint also accepts the token issued right after the password, before MFA.
  test("should refuse a session that has not completed the MFA the org requires", async () => {
    // Setup
    const { oauthAuthorizationService, consent } = await arrange({ enforceMfa: true });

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

  // A shared session would have one connection's refresh rotate the other's token, which then reads as reuse.
  test("should give every MCP consent its own session, and share one for a REST consent", async () => {
    // Setup
    const { oauthAuthorizationService, consent, publicConsent, sessionStore, user } = await arrange();

    // Action
    await oauthAuthorizationService.authorizeConsent(publicConsent());
    await oauthAuthorizationService.authorizeConsent(publicConsent());
    await oauthAuthorizationService.authorizeConsent(consent());
    await oauthAuthorizationService.authorizeConsent(consent());

    // Assert
    expect(await sessionStore.listByUser(user.id)).toHaveLength(3);
  });

  test("should grant a public client the org the user consented from", async () => {
    // Setup
    const { oauthAuthorizationService, publicConsent, org } = await arrange();

    // Action
    const result = await oauthAuthorizationService.authorizeConsent(publicConsent());

    // Assert
    expect(result).toMatchObject({ clientName: "Claude", orgId: org.id, resource: MCP_RESOURCE });
  });
});

describe("OauthAuthorizationService.redeemAuthorizationCode", () => {
  test("should redeem a code once", async () => {
    // Setup
    const { oauthAuthorizationService, consent, codeFrom, client, clientSecret } = await arrange();
    const { callbackUrl } = await oauthAuthorizationService.authorizeConsent(consent());
    const redeem = () =>
      oauthAuthorizationService.redeemAuthorizationCode({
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
    const { oauthAuthorizationService, consent, codeFrom, client, clientSecret } = await arrange();
    const { callbackUrl } = await oauthAuthorizationService.authorizeConsent(consent());
    const code = codeFrom(callbackUrl);

    // Action
    const wrong = oauthAuthorizationService.redeemAuthorizationCode({
      clientId: client.clientId,
      clientSecret: "not-the-secret",
      code,
      redirectUri: REDIRECT_URI
    });
    await expect(wrong).rejects.toThrow(
      new OauthGrantRefusedError(OauthGrantRefusalCode.InvalidClient, "Invalid OAuth client credentials.")
    );
    const right = await oauthAuthorizationService.redeemAuthorizationCode({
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
    const { oauthAuthorizationService, publicConsent, codeFrom } = await arrange();
    const { callbackUrl } = await oauthAuthorizationService.authorizeConsent(publicConsent());

    // Action
    const tokens = await oauthAuthorizationService.redeemAuthorizationCode({
      clientId: PUBLIC_CLIENT_ID,
      code: codeFrom(callbackUrl),
      redirectUri: REDIRECT_URI,
      codeVerifier: CODE_VERIFIER
    });

    // Assert
    expect(tokens.expiresIn).toBe(3600);
    expect(tokens.refreshToken).toBeTruthy();
    expect(decode(tokens.accessToken)).toMatchObject({ oauthClientId: PUBLIC_CLIENT_ID, aud: MCP_RESOURCE });
  });

  // A code outlives the consent that issued it.
  test("should refuse a code issued before MCP access was turned off as an invalid grant", async () => {
    // Setup
    const { oauthAuthorizationService, publicConsent, codeFrom, settings } = await arrange();
    const { callbackUrl } = await oauthAuthorizationService.authorizeConsent(publicConsent());
    settings.mcpEnabled = false;

    // Action
    const result = oauthAuthorizationService.redeemAuthorizationCode({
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
    const { oauthAuthorizationService, consent, codeFrom, client, clientSecret } = await arrange({
      userTokenExpiration: "5m"
    });
    const { callbackUrl } = await oauthAuthorizationService.authorizeConsent(consent());

    // Action
    const tokens = await oauthAuthorizationService.redeemAuthorizationCode({
      clientId: client.clientId,
      clientSecret,
      code: codeFrom(callbackUrl),
      redirectUri: REDIRECT_URI
    });

    // Assert
    expect(tokens.expiresIn).toBe(300);
  });
});

describe("OauthAuthorizationService.refreshTokens", () => {
  const issue = async () => {
    const context = await arrange();
    const { callbackUrl } = await context.oauthAuthorizationService.authorizeConsent(
      context.consent({ scope: "secrets:describe", resource: MCP_RESOURCE })
    );
    const tokens = await context.oauthAuthorizationService.redeemAuthorizationCode({
      clientId: context.client.clientId,
      clientSecret: context.clientSecret,
      code: context.codeFrom(callbackUrl),
      redirectUri: REDIRECT_URI
    });
    return { ...context, tokens };
  };

  test("should rotate the refresh token and carry the consented scopes and resource forward", async () => {
    // Setup
    const { oauthAuthorizationService, client, clientSecret, tokens } = await issue();

    // Action
    const refreshed = await oauthAuthorizationService.refreshTokens({
      clientId: client.clientId,
      clientSecret,
      refreshToken: tokens.refreshToken as string
    });

    // Assert
    expect(refreshed.scope).toBe("secrets:describe");
    expect(refreshed.refreshToken).toBeTruthy();
    expect(refreshed.refreshToken).not.toBe(tokens.refreshToken);
    expect(decode(refreshed.accessToken)).toMatchObject({ scopes: ["secrets:describe"], aud: MCP_RESOURCE });
    expect(decode(refreshed.refreshToken as string).refreshVersion).toBe(
      Number(decode(tokens.refreshToken as string).refreshVersion) + 1
    );
  });

  test("should refuse a refresh token issued to another client", async () => {
    // Setup
    const { oauthAuthorizationService, oauthClientService, adminActor, tokens } = await issue();
    const { client: other, clientSecret: otherSecret } = await oauthClientService.createClient({
      actor: adminActor,
      name: "Other Agent",
      grantTypes: [OauthGrantType.AuthorizationCode, OauthGrantType.RefreshToken],
      redirectUris: [REDIRECT_URI]
    });

    // Action
    const result = oauthAuthorizationService.refreshTokens({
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
    const { oauthAuthorizationService, oauthClientService, adminActor, tokens } = await issue();
    const { client: noRefresh, clientSecret } = await oauthClientService.createClient({
      actor: adminActor,
      name: "Codes Only",
      grantTypes: [OauthGrantType.AuthorizationCode],
      redirectUris: [REDIRECT_URI]
    });

    // Action
    const result = oauthAuthorizationService.refreshTokens({
      clientId: noRefresh.clientId,
      clientSecret,
      refreshToken: tokens.refreshToken as string
    });

    // Assert
    await expect(result).rejects.toMatchObject({ code: OauthGrantRefusalCode.UnauthorizedClient });
  });
});

describe("OauthAuthorizationService.exchangeSubjectToken", () => {
  const arrangeExchange = async ({
    enforceMfa = false,
    idpSatisfiesMfa = true
  }: { enforceMfa?: boolean; idpSatisfiesMfa?: boolean } = {}) => {
    const context = await arrange({ enforceMfa });
    const { client: exchangeClient, clientSecret: exchangeSecret } = await context.oauthClientService.createClient({
      actor: context.adminActor,
      name: "Acme Federation",
      grantTypes: [OauthGrantType.TokenExchange],
      redirectUris: [],
      tokenExchangeAudience: "api://mcp",
      tokenExchangeIdpSatisfiesMfa: idpSatisfiesMfa
    });
    context.userAliasStore.add(context.user.id, {
      aliasType: UserAliasType.OIDC,
      externalId: "idp-subject",
      orgId: context.org.id,
      isEmailVerified: true
    });
    context.subjectTokenVerifier.accept("subject-token", {
      orgId: context.org.id,
      audience: "api://mcp",
      subject: "idp-subject"
    });
    const exchange = (subjectToken = "subject-token") =>
      context.oauthAuthorizationService.exchangeSubjectToken({
        clientId: exchangeClient.clientId,
        clientSecret: exchangeSecret,
        subjectToken,
        ip: "203.0.113.1"
      });
    return { ...context, exchangeClient, exchangeSecret, exchange };
  };

  test("should issue an access token carrying the user's own permissions, and what the audit event records", async () => {
    // Setup
    const { exchange, exchangeClient, user, org } = await arrangeExchange();

    // Action
    const result = await exchange();

    // Assert
    expect(decode(result.accessToken)).toMatchObject({
      oauthClientId: exchangeClient.clientId,
      userId: user.id,
      organizationId: org.id,
      authMethod: AuthMethod.OIDC,
      isMfaVerified: true,
      delegation: OauthDelegationMode.Full
    });
    expect(decode(result.accessToken)).not.toHaveProperty("scopes");
    expect(result.expiresIn).toBe(86400);
    expect(result.audit).toMatchObject({
      orgId: org.id,
      user: { id: user.id, email: user.email, username: user.username },
      client: { id: exchangeClient.id, clientId: exchangeClient.clientId, name: "Acme Federation" },
      subjectExternalId: "idp-subject"
    });
  });

  test("should refuse a subject token the verifier does not accept", async () => {
    // Setup
    const { exchange } = await arrangeExchange();

    // Action
    const result = exchange("forged-token");

    // Assert
    await expect(result).rejects.toBeInstanceOf(AuthenticationRefusedError);
  });

  // The caller can do nothing about the org's identity provider, so its words are passed on as a server error.
  test("should report an identity provider that cannot be reached as an issuance failure, with its message", async () => {
    // Setup
    const { exchange, subjectTokenVerifier } = await arrangeExchange();
    subjectTokenVerifier.failure = new ExternalSystemError({ message: "The OIDC provider could not be reached." });

    // Action
    const result = exchange();

    // Assert
    await expect(result).rejects.toThrow(
      new OauthIssuanceFailedError({ message: "The OIDC provider could not be reached." })
    );
  });

  test("should refuse a subject who has not signed in through the org's OIDC SSO yet", async () => {
    // Setup
    const { exchange, subjectTokenVerifier, org } = await arrangeExchange();
    subjectTokenVerifier.accept("stranger-token", { orgId: org.id, audience: "api://mcp", subject: "stranger" });

    // Action
    const result = exchange("stranger-token");

    // Assert
    await expect(result).rejects.toThrow(
      "The user this token identifies has not signed in to Infisical through your organization's OIDC SSO yet."
    );
  });

  test.each([
    [
      "invited",
      { status: OrgMembershipStatus.Invited },
      "The user this token identifies has been invited to this application's organization but has not joined it yet."
    ],
    [
      "deactivated",
      { isActive: false },
      "The membership of the user this token identifies has been deactivated in this organization, so an application cannot act on their behalf."
    ]
  ])("should refuse a subject whose membership is %s", async (_case, membership, message) => {
    // Setup
    const { exchange, subjectTokenVerifier, userStore, userAliasStore, addMember, org } = await arrangeExchange();
    const member = userStore.add();
    await addMember(org.id, member.id, membership);
    userAliasStore.add(member.id, {
      aliasType: UserAliasType.OIDC,
      externalId: "member-subject",
      orgId: org.id,
      isEmailVerified: true
    });
    subjectTokenVerifier.accept("member-token", { orgId: org.id, audience: "api://mcp", subject: "member-subject" });

    // Action
    const result = exchange("member-token");

    // Assert
    await expect(result).rejects.toThrow(new AuthenticationRefusedError({ message }));
  });

  test("should refuse a user the org requires MFA of, unless the application relies on an identity provider that enforces it", async () => {
    // Setup
    const untrusting = await arrangeExchange({ enforceMfa: true, idpSatisfiesMfa: false });
    const trusting = await arrangeExchange({ enforceMfa: true, idpSatisfiesMfa: true });

    // Action
    const issued = await trusting.exchange();
    const refused = untrusting.exchange();

    // Assert
    await expect(refused).rejects.toThrow("Multi-factor authentication is required for this user");
    expect(issued.accessToken).toBeTruthy();
  });

  test("should refuse a client that is not registered for token exchange", async () => {
    // Setup
    const { oauthAuthorizationService, client, clientSecret } = await arrangeExchange();

    // Action
    const result = oauthAuthorizationService.exchangeSubjectToken({
      clientId: client.clientId,
      clientSecret,
      subjectToken: "subject-token",
      ip: "203.0.113.1"
    });

    // Assert
    await expect(result).rejects.toMatchObject({ code: OauthGrantRefusalCode.UnauthorizedClient });
  });

  // A rotation's sweep reaps only sessions that already exist, so one created while it ran is caught by the re-read.
  test("should refuse and revoke when the secret is rotated while the session is being created", async () => {
    // Setup
    const { exchange, exchangeClient, oauthClientService, adminActor, sessionService, sessionStore, user } =
      await arrangeExchange();
    const createSession = sessionService.createSession.bind(sessionService);
    vi.spyOn(sessionService, "createSession").mockImplementation(async (device) => {
      const session = await createSession(device);
      await oauthClientService.rotateClientSecret({ actor: adminActor, clientDbId: exchangeClient.id });
      return session;
    });

    // Action
    const result = exchange();

    // Assert
    await expect(result).rejects.toMatchObject({
      code: OauthGrantRefusalCode.InvalidClient,
      message:
        "This application's credentials or configuration changed while the token was being issued. Retry with the application's current client secret."
    });
    expect(await sessionStore.listByUser(user.id)).toEqual([]);
  });
  test("should reuse its application's session, but never one recorded as an MCP connection", async () => {
    // Setup
    const { exchange, exchangeClient, sessionService, oauthAuthorizationStore, user, org } = await arrangeExchange();
    const mcpSession = await sessionService.createSession({
      userId: user.id,
      ip: "203.0.113.1",
      userAgent: `Infisical OAuth - ${exchangeClient.clientId}`
    });
    await oauthAuthorizationStore.insert(
      OauthAuthorization.create({
        sessionId: mcpSession.id,
        orgId: org.id,
        clientName: "Acme Federation",
        scopes: ["secrets:describe"],
        resource: OauthAuthorizationResource.Mcp
      })
    );

    // Action
    const first = await exchange();
    const second = await exchange();

    // Assert
    const sessionOf = (token: string) => (decode(token) as { tokenVersionId: string }).tokenVersionId;
    expect(sessionOf(first.accessToken)).not.toBe(mcpSession.id);
    expect(sessionOf(second.accessToken)).toBe(sessionOf(first.accessToken));
  });
});

describe("OauthAuthorizationService.assertOrgMcpAccess", () => {
  test("should allow an org with MCP access on and refuse one with it off, by name", async () => {
    // Setup
    const on = await arrange();
    const off = await arrange({ mcpEnabled: false });

    // Action
    const allowed = on.oauthAuthorizationService.assertOrgMcpAccess(on.adminActor);
    const refused = off.oauthAuthorizationService.assertOrgMcpAccess(off.adminActor);

    // Assert
    await expect(allowed).resolves.toBeUndefined();
    await expect(refused).rejects.toThrow(new PermissionDeniedError({ message: MCP_OFF_MESSAGE }));
  });

  test("should refuse an org that no longer exists", async () => {
    // Setup
    const { oauthAuthorizationService, organizationsService, adminActor, org } = await arrange();
    organizationsService.settings.delete(org.id);

    // Action
    const result = oauthAuthorizationService.assertOrgMcpAccess(adminActor);

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Organization with ID '${org.id}' not found` })
    );
  });

  // Every tool call in one request checks this, so the org is read once per request.
  test("should read the org once per actor context", async () => {
    // Setup
    const { oauthAuthorizationService, organizationsService, adminActor, org } = await arrange();
    const read = vi.spyOn(organizationsService, "findOrganizationSettings");

    // Action
    await oauthAuthorizationService.assertOrgMcpAccess(adminActor);
    await oauthAuthorizationService.assertOrgMcpAccess(adminActor);
    await oauthAuthorizationService.assertOrgMcpAccess(
      actorContext({ principal: adminActor.principal, org: adminActor.org })
    );

    // Assert
    expect(read.mock.calls).toEqual([[org.id], [org.id]]);
  });
});

describe("OauthAuthorizationService.getServerUrls", () => {
  test("should name the issuer and the MCP resource on SITE_URL", async () => {
    // Setup
    const { oauthAuthorizationService } = await arrange();

    // Action
    const urls = oauthAuthorizationService.getServerUrls();

    // Assert
    expect(urls).toEqual({
      issuer: "https://app.example.com/api/v1/oauth",
      mcpResource: MCP_RESOURCE,
      mcpResourceMetadata: "https://app.example.com/.well-known/oauth-protected-resource/api/mcp"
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
  const recordedFor = async (context: Awaited<ReturnType<typeof arrange>>, orgId = context.org.id) =>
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
    const context = await arrange();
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
    const context = await arrange();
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
    const context = await arrange();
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

  test("should record nothing more when an MCP code is exchanged, since its consent already did", async () => {
    // Setup
    const context = await arrange();
    const { oauthAuthorizationService, publicConsent, codeFrom } = context;
    const { callbackUrl } = await oauthAuthorizationService.authorizeConsent(publicConsent());

    // Action
    await oauthAuthorizationService.redeemAuthorizationCode({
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
    const { oauthAuthorizationService, publicConsent, codeFrom, sessionService, user } = await arrange();
    const { callbackUrl } = await oauthAuthorizationService.authorizeConsent(publicConsent());
    const findSession = vi.spyOn(sessionService, "findSession");

    // Action
    await oauthAuthorizationService.redeemAuthorizationCode({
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

  // A session issued before oauth_authorizations existed, with a refresh token bound to the MCP server or not.
  const legacyRefreshToken = async (
    context: Awaited<ReturnType<typeof arrange>>,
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

  test("should record a connection made before connections were recorded at its next refresh, named after its host", async () => {
    // Setup
    const context = await arrange();
    const { session, refreshToken } = await legacyRefreshToken(context, {
      oauthClientId: PUBLIC_CLIENT_ID,
      resource: MCP_RESOURCE
    });

    // Action
    await context.oauthAuthorizationService.refreshTokens({ clientId: PUBLIC_CLIENT_ID, refreshToken });

    // Assert
    expect(await recordedFor(context)).toEqual([
      expect.objectContaining({ id: session.id, clientName: "claude.example.com", scopes: ["secrets:describe"] })
    ]);
  });

  test("should record an org's own application at its next refresh, named after the application", async () => {
    // Setup
    const context = await arrange();
    const { session, refreshToken } = await legacyRefreshToken(context, {
      oauthClientId: context.client.clientId,
      resource: MCP_RESOURCE
    });

    // Action
    const tokens = await context.oauthAuthorizationService.refreshTokens({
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
    const context = await arrange();
    const { refreshToken } = await legacyRefreshToken(context, { oauthClientId: context.client.clientId });

    // Action
    await context.oauthAuthorizationService.refreshTokens({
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
    const context = await arrange();
    const { refreshToken } = await legacyRefreshToken(context, {
      oauthClientId: PUBLIC_CLIENT_ID,
      resource: MCP_RESOURCE
    });
    vi.spyOn(context.oauthAuthorizationStore, "insertIfMissing").mockResolvedValue(false);

    // Action
    const result = context.oauthAuthorizationService.refreshTokens({ clientId: PUBLIC_CLIENT_ID, refreshToken });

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

describe("OauthAuthorizationService.listMcpConnections", () => {
  test("should list the org's MCP connections, with the member and the client each was issued to", async () => {
    // Setup
    const { oauthAuthorizationService, publicConsent, adminActor, user, userStore, sessionStore } = await arrange();
    await oauthAuthorizationService.authorizeConsent(publicConsent());
    const [session] = await sessionStore.listByUser(user.id);
    const member = (await userStore.findById(user.id))?.toJSON();

    // Action
    const result = await oauthAuthorizationService.listMcpConnections({
      actor: adminActor,
      offset: 0,
      limit: 20,
      search: "claude"
    });

    // Assert
    expect(result).toEqual({
      totalCount: 1,
      connections: [
        {
          id: session.id,
          clientId: PUBLIC_CLIENT_ID,
          clientName: "Claude",
          scopes: ["secrets:describe"],
          createdAt: expect.any(Date) as unknown,
          lastUsedAt: expect.any(Date) as unknown,
          isOrgMember: true,
          user: {
            id: user.id,
            email: member?.email ?? null,
            username: member?.username,
            firstName: member?.firstName ?? null,
            lastName: member?.lastName ?? null
          }
        }
      ]
    });
  });

  test.each([
    { case: "an active member", membership: {}, expected: true },
    { case: "a deactivated member", membership: { isActive: false }, expected: false },
    { case: "an invited member", membership: { status: OrgMembershipStatus.Invited }, expected: false },
    { case: "someone removed from the org", membership: null, expected: false }
  ])(
    "should list and revoke a connection whose user is $case, saying whether they are a member",
    async ({ membership, expected }) => {
      // Setup
      const {
        oauthAuthorizationService,
        oauthAuthorizationStore,
        sessionService,
        userStore,
        addMember,
        adminActor,
        org
      } = await arrange();
      const connected = userStore.add({ email: "connected@example.com" });
      if (membership) await addMember(org.id, connected.id, membership);
      const session = await sessionService.createSession({
        userId: connected.id,
        ip: "203.0.113.1",
        userAgent: `Infisical OAuth - ${PUBLIC_CLIENT_ID}`
      });
      await oauthAuthorizationStore.insert(
        OauthAuthorization.create({
          sessionId: session.id,
          orgId: org.id,
          clientName: "Claude",
          scopes: ["secrets:describe"],
          resource: OauthAuthorizationResource.Mcp
        })
      );

      // Action
      const { connections } = await oauthAuthorizationService.listMcpConnections({
        actor: adminActor,
        offset: 0,
        limit: 20
      });
      const revoked = await oauthAuthorizationService.revokeMcpConnection({
        actor: adminActor,
        connectionId: session.id
      });

      // Assert
      expect(connections).toEqual([revoked]);
      expect(revoked).toMatchObject({
        id: session.id,
        clientId: PUBLIC_CLIENT_ID,
        isOrgMember: expected,
        user: { id: connected.id, email: "connected@example.com" }
      });
    }
  );

  test("should leave out another org's connections", async () => {
    // Setup
    const { oauthAuthorizationService, publicConsent, adminActor, addOrg, addMember, user } = await arrange();
    const { org: otherOrg } = addOrg({ name: "Other Corp" });
    await addMember(otherOrg.id, user.id);
    await oauthAuthorizationService.authorizeConsent(publicConsent({ orgId: otherOrg.id }));

    // Action
    const result = await oauthAuthorizationService.listMcpConnections({ actor: adminActor, offset: 0, limit: 20 });

    // Assert
    expect(result).toEqual({ connections: [], totalCount: 0 });
  });

  test("should refuse a member who cannot edit the org's settings", async () => {
    // Setup
    const { oauthAuthorizationService, user, org } = await arrange();
    const memberActor = actorContext({ principal: userPrincipal({ id: user.id }), org });

    // Action
    const result = oauthAuthorizationService.listMcpConnections({ actor: memberActor, offset: 0, limit: 20 });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(result).rejects.toMatchObject({
      denial: { action: OrgPermissionActions.Edit, subject: OrgPermissionSubjects.Settings }
    });
  });
});

describe("OauthAuthorizationService.revokeMcpConnection", () => {
  const connect = async () => {
    const context = await arrange();
    const { callbackUrl } = await context.oauthAuthorizationService.authorizeConsent(context.publicConsent());
    const tokens = await context.oauthAuthorizationService.redeemAuthorizationCode({
      clientId: PUBLIC_CLIENT_ID,
      code: context.codeFrom(callbackUrl),
      redirectUri: REDIRECT_URI,
      codeVerifier: CODE_VERIFIER
    });
    const [session] = await context.sessionStore.listByUser(context.user.id);
    return { ...context, tokens, connectionId: session.id };
  };

  test("should delete the connection's session, so its refresh token stops working and it leaves the list", async () => {
    // Setup
    const { oauthAuthorizationService, adminActor, connectionId, tokens, user } = await connect();

    // Action
    const connection = await oauthAuthorizationService.revokeMcpConnection({ actor: adminActor, connectionId });

    // Assert
    expect(connection).toMatchObject({ id: connectionId, clientName: "Claude", user: { id: user.id } });
    await expect(
      oauthAuthorizationService.refreshTokens({
        clientId: PUBLIC_CLIENT_ID,
        refreshToken: tokens.refreshToken as string
      })
    ).rejects.toBeInstanceOf(AuthenticationRefusedError);
    expect(
      (await oauthAuthorizationService.listMcpConnections({ actor: adminActor, offset: 0, limit: 20 })).totalCount
    ).toBe(0);
  });

  test("should refuse a member who cannot edit the org's settings, leaving the connection", async () => {
    // Setup
    const { oauthAuthorizationService, adminActor, connectionId, user, org } = await connect();
    const memberActor = actorContext({ principal: userPrincipal({ id: user.id }), org });

    // Action
    const result = oauthAuthorizationService.revokeMcpConnection({ actor: memberActor, connectionId });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(
      (await oauthAuthorizationService.listMcpConnections({ actor: adminActor, offset: 0, limit: 20 })).totalCount
    ).toBe(1);
  });

  test.each([
    { case: "is in another org", otherOrg: true, raced: false },
    { case: "was revoked a moment ago", otherOrg: false, raced: true }
  ])("should not find a connection that $case", async ({ otherOrg, raced }) => {
    // Setup
    const context = await connect();
    const { oauthAuthorizationService, adminActor, connectionId, sessionService, addOrg, addMember, admin } = context;
    let actor = adminActor;
    if (otherOrg) {
      const { org } = addOrg({ name: "Other Corp" });
      await addMember(org.id, admin.id, { role: "admin" });
      actor = actorContext({ principal: adminActor.principal, org });
    }
    if (raced) vi.spyOn(sessionService, "revokeSession").mockResolvedValue(false);

    // Action
    const result = oauthAuthorizationService.revokeMcpConnection({ actor, connectionId });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `MCP connection with ID '${connectionId}' not found` })
    );
  });

  test("should not find a connection revoked twice, so the second revoke records nothing", async () => {
    // Setup
    const { oauthAuthorizationService, adminActor, connectionId } = await connect();
    await oauthAuthorizationService.revokeMcpConnection({ actor: adminActor, connectionId });

    // Action
    const again = oauthAuthorizationService.revokeMcpConnection({ actor: adminActor, connectionId });

    // Assert
    await expect(again).rejects.toThrow(
      new EntityNotFoundError({ message: `MCP connection with ID '${connectionId}' not found` })
    );
  });
});

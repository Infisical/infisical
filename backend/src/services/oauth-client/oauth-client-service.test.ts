import { OrgPermissionActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { ForbiddenRequestError, NotFoundError, UnauthorizedError } from "@app/lib/errors";

import { computePkceChallenge } from "./oauth-client-fns";
import { oauthClientServiceFactory } from "./oauth-client-service";
import { OauthAuthorizationResource, OauthGrantType } from "./oauth-client-types";
import { OauthTokenError, OauthTokenErrorCode } from "./oauth-token-error";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));
// A public client's metadata document can't be fetched in tests, which is the failure the name fallback handles.
vi.mock("@app/lib/validator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/validator")>()),
  safeRequest: { get: vi.fn().mockRejectedValue(new Error("network unavailable")) }
}));
vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({
    SITE_URL: "https://app.example.com",
    AUTH_SECRET: "test-auth-secret",
    JWT_AUTH_LIFETIME: "1d",
    JWT_REFRESH_LIFETIME: "90d"
  })
}));

const MCP_RESOURCE = "https://app.example.com/api/mcp";
const REDIRECT_URI = "https://client.example.com/callback";
const MCP_OFF_MESSAGE =
  "MCP access is turned off for the organization Acme Corp. An organization admin can turn it back on in Organization Settings.";

const registeredClient = {
  id: "client-row-id",
  clientId: "registered-client",
  orgId: "org-id",
  name: "Acme Agent",
  description: null,
  redirectUris: [REDIRECT_URI],
  requirePkce: false,
  grantTypes: [OauthGrantType.AuthorizationCode, OauthGrantType.RefreshToken],
  accessTokenTTL: null
};

const createService = ({ mcpEnabled }: { mcpEnabled: boolean }) => {
  const org = { id: "org-id", name: "Acme Corp", rootOrgId: null, mcpEnabled, enforceMfa: false };
  const keyStore = { setItemWithExpiry: vi.fn(), getItem: vi.fn(), deleteItem: vi.fn() };
  const tokenService = {
    getUserTokenSession: vi.fn().mockResolvedValue({ id: "session-id" }),
    createUserTokenSession: vi.fn().mockResolvedValue({ id: "session-id" }),
    getUserTokenSessionById: vi.fn(),
    validateRefreshToken: vi.fn(),
    validateRefreshTokenAccess: vi.fn(),
    rotateRefreshToken: vi.fn(),
    markSessionUsed: vi.fn()
  };
  const permission = { assert: vi.fn() };
  const oauthAuthorizationDAL = {
    insertIfMissing: vi.fn().mockResolvedValue(true),
    existsForSession: vi.fn(),
    findByOrg: vi.fn(),
    findOneInOrg: vi.fn(),
    deleteSessionInOrg: vi.fn()
  };

  const service = oauthClientServiceFactory({
    oauthClientDAL: { findOne: vi.fn().mockResolvedValue(registeredClient) },
    oauthAuthorizationDAL,
    actorContextService: { forPrincipal: vi.fn().mockResolvedValue({}) },
    ssoSessionService: { findSsoSessionRefusal: vi.fn().mockResolvedValue(null) },
    orgPermissionService: { getOrgPermission: vi.fn().mockResolvedValue(permission) },
    keyStore,
    tokenService,
    orgDAL: { findById: vi.fn().mockResolvedValue(org), findEffectiveOrgMembership: vi.fn() },
    userDAL: { findById: vi.fn().mockResolvedValue({ id: "user-id", isMfaEnabled: false }) },
    oidcConfigDAL: { findOne: vi.fn() },
    userAliasDAL: { findOne: vi.fn() },
    auditLogService: { createAuditLog: vi.fn() }
  } as never);

  return { service, keyStore, tokenService, permission, oauthAuthorizationDAL };
};

const consent = (resource?: string) => ({
  clientId: registeredClient.clientId,
  redirectUri: REDIRECT_URI,
  scope: resource ? "secrets:describe" : undefined,
  resource,
  orgId: "org-id",
  userId: "user-id",
  authMethod: AuthMethod.EMAIL,
  ip: "203.0.113.1"
});

describe("MCP access turned off for the organization", () => {
  test("consent to the MCP server is refused and issues no code", async () => {
    const { service, keyStore } = createService({ mcpEnabled: false });

    await expect(service.authorizeConsent(consent(MCP_RESOURCE))).rejects.toThrow(
      new ForbiddenRequestError({ message: MCP_OFF_MESSAGE })
    );
    expect(keyStore.setItemWithExpiry).not.toHaveBeenCalled();
  });

  test("consent that doesn't ask for the MCP server still works", async () => {
    const { service, keyStore } = createService({ mcpEnabled: false });

    const { callbackUrl } = await service.authorizeConsent(consent());

    expect(new URL(callbackUrl).searchParams.get("code")).toBeTruthy();
    expect(keyStore.setItemWithExpiry).toHaveBeenCalled();
  });

  test("consent to the MCP server works while it's on", async () => {
    const { service } = createService({ mcpEnabled: true });

    await expect(service.authorizeConsent(consent(MCP_RESOURCE))).resolves.toMatchObject({
      resource: MCP_RESOURCE
    });
  });

  test("a registered application's consent page is refused before sign-in, without naming the organization", async () => {
    const { service } = createService({ mcpEnabled: false });

    await expect(
      service.getAuthorizeInfo({
        clientId: registeredClient.clientId,
        redirectUri: REDIRECT_URI,
        scope: "secrets:describe",
        resource: MCP_RESOURCE
      })
    ).rejects.toThrow(
      "MCP access is turned off for the organization this application belongs to. An organization admin can turn it back on in Organization Settings."
    );
  });

  test("a code issued before MCP access was turned off can't be exchanged for tokens", async () => {
    const { service, keyStore, tokenService } = createService({ mcpEnabled: false });
    const clientId = "https://client.example.com/oauth/metadata.json";
    const codeVerifier = "a".repeat(43);
    keyStore.getItem.mockResolvedValue(
      JSON.stringify({
        clientId,
        orgId: "org-id",
        userId: "user-id",
        authMethod: AuthMethod.EMAIL,
        tokenVersionId: "session-id",
        redirectUri: REDIRECT_URI,
        codeChallenge: computePkceChallenge(codeVerifier),
        codeChallengeMethod: "S256",
        scopes: ["secrets:describe"],
        resource: MCP_RESOURCE
      })
    );

    const exchange = service.exchangeToken({
      grantType: OauthGrantType.AuthorizationCode,
      clientId,
      code: "code",
      redirectUri: REDIRECT_URI,
      codeVerifier
    });

    await expect(exchange).rejects.toBeInstanceOf(OauthTokenError);
    await expect(exchange).rejects.toMatchObject({
      oauthErrorCode: OauthTokenErrorCode.InvalidGrant,
      message: MCP_OFF_MESSAGE
    });
    expect(tokenService.getUserTokenSessionById).not.toHaveBeenCalled();
  });
});

const PUBLIC_CLIENT_ID = "https://client.example.com/oauth/metadata.json";

describe("Recording MCP connections", () => {
  beforeAll(async () => {
    process.env.FIPS_ENABLED = "false";
    await crypto.initialize(async () => null);
  });

  afterAll(() => {
    delete process.env.FIPS_ENABLED;
  });

  test("consent passes the client's name on to the code exchange", async () => {
    const { service, keyStore } = createService({ mcpEnabled: true });

    await service.authorizeConsent(consent(MCP_RESOURCE));

    const [[, , payload]] = keyStore.setItemWithExpiry.mock.calls as [[string, number, string]];
    expect(JSON.parse(payload)).toMatchObject({ clientName: "Acme Agent" });
  });

  test("every MCP consent to an organization's own application gets its own session", async () => {
    const { service, tokenService } = createService({ mcpEnabled: true });

    await service.authorizeConsent(consent(MCP_RESOURCE));

    expect(tokenService.createUserTokenSession).toHaveBeenCalled();
    expect(tokenService.getUserTokenSession).not.toHaveBeenCalled();
  });

  test("a REST consent to an organization's own application reuses the user's session for it", async () => {
    const { service, tokenService } = createService({ mcpEnabled: true });

    await service.authorizeConsent(consent());

    expect(tokenService.getUserTokenSession).toHaveBeenCalled();
    expect(tokenService.createUserTokenSession).not.toHaveBeenCalled();
  });

  const exchangeMcpCode = (
    setup: ReturnType<typeof createService>,
    { resource }: { resource?: string } = { resource: MCP_RESOURCE }
  ) => {
    const codeVerifier = "a".repeat(43);
    setup.keyStore.getItem.mockResolvedValue(
      JSON.stringify({
        clientId: PUBLIC_CLIENT_ID,
        orgId: "org-id",
        userId: "user-id",
        authMethod: AuthMethod.EMAIL,
        tokenVersionId: "session-id",
        redirectUri: REDIRECT_URI,
        codeChallenge: computePkceChallenge(codeVerifier),
        codeChallengeMethod: "S256",
        scopes: ["secrets:read"],
        resource,
        clientName: "Claude Code"
      })
    );
    setup.tokenService.getUserTokenSessionById.mockResolvedValue({
      id: "session-id",
      accessVersion: 1,
      refreshVersion: 1
    });

    return setup.service.exchangeToken({
      grantType: OauthGrantType.AuthorizationCode,
      clientId: PUBLIC_CLIENT_ID,
      code: "code",
      redirectUri: REDIRECT_URI,
      codeVerifier
    });
  };

  test("exchanging a code records the connection under the organization it was granted", async () => {
    const setup = createService({ mcpEnabled: true });

    await exchangeMcpCode(setup);

    expect(setup.oauthAuthorizationDAL.insertIfMissing).toHaveBeenCalledWith({
      sessionId: "session-id",
      orgId: "org-id",
      clientName: "Claude Code",
      scopes: ["secrets:read"],
      resource: OauthAuthorizationResource.Mcp
    });
  });

  test("a code for the REST API records nothing, since only MCP connections are recorded", async () => {
    const setup = createService({ mcpEnabled: true });

    await exchangeMcpCode(setup, { resource: undefined });

    expect(setup.oauthAuthorizationDAL.insertIfMissing).not.toHaveBeenCalled();
  });

  test("a code exchanged after its session was revoked is refused rather than failing with a server error", async () => {
    const setup = createService({ mcpEnabled: true });
    setup.oauthAuthorizationDAL.insertIfMissing.mockResolvedValue(false);

    await expect(exchangeMcpCode(setup)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  const refresh = (service: ReturnType<typeof createService>["service"]) =>
    service.exchangeToken({
      grantType: OauthGrantType.RefreshToken,
      clientId: PUBLIC_CLIENT_ID,
      refreshToken: "refresh-token"
    } as never);

  const mockValidRefreshToken = (
    tokenService: ReturnType<typeof createService>["tokenService"],
    { aud }: { aud?: string } = { aud: MCP_RESOURCE }
  ) => {
    tokenService.validateRefreshToken.mockResolvedValue({
      decodedToken: {
        authMethod: AuthMethod.EMAIL,
        userId: "user-id",
        organizationId: "org-id",
        oauthClientId: PUBLIC_CLIENT_ID,
        scopes: ["secrets:describe"],
        aud
      },
      tokenVersion: { id: "legacy-session-id", accessVersion: 1 },
      isGraceHit: false
    });
    tokenService.rotateRefreshToken.mockResolvedValue({ isGraceHit: false, updatedSession: { refreshVersion: 2 } });
  };

  test("a connection made before connections were recorded gets its row at its next refresh", async () => {
    const { service, tokenService, oauthAuthorizationDAL } = createService({ mcpEnabled: true });
    mockValidRefreshToken(tokenService);
    oauthAuthorizationDAL.existsForSession.mockResolvedValue(false);

    await refresh(service);

    expect(oauthAuthorizationDAL.insertIfMissing).toHaveBeenCalledWith({
      sessionId: "legacy-session-id",
      orgId: "org-id",
      clientName: "client.example.com",
      scopes: ["secrets:describe"],
      resource: OauthAuthorizationResource.Mcp
    });
  });

  test("refreshing a REST API token neither reads nor writes connections", async () => {
    const { service, tokenService, oauthAuthorizationDAL } = createService({ mcpEnabled: true });
    mockValidRefreshToken(tokenService, { aud: undefined });

    await refresh(service);

    expect(oauthAuthorizationDAL.existsForSession).not.toHaveBeenCalled();
    expect(oauthAuthorizationDAL.insertIfMissing).not.toHaveBeenCalled();
  });

  test("a refresh of a recorded connection writes nothing", async () => {
    const { service, tokenService, oauthAuthorizationDAL } = createService({ mcpEnabled: true });
    mockValidRefreshToken(tokenService);
    oauthAuthorizationDAL.existsForSession.mockResolvedValue(true);

    await refresh(service);

    expect(oauthAuthorizationDAL.insertIfMissing).not.toHaveBeenCalled();
  });
});

const actor = { org: { id: "org-id" } } as never;

const connectionRow = {
  sessionId: "11111111-1111-4111-8111-111111111111",
  clientName: "Claude Code",
  scopes: ["secrets:describe"],
  sessionUserAgent: `Infisical OAuth - ${PUBLIC_CLIENT_ID}`,
  authorizedAt: new Date("2026-11-27T14:12:00Z"),
  lastUsedAt: new Date("2026-11-30T09:58:00Z"),
  userId: "user-id",
  email: "ava@example.com",
  username: "ava@example.com",
  firstName: "Ava",
  lastName: "Chen",
  isOrgMember: false
};

describe("Organization MCP connections", () => {
  test("listing needs permission to read organization settings and only returns this organization's MCP connections", async () => {
    const { service, permission, oauthAuthorizationDAL } = createService({ mcpEnabled: true });
    oauthAuthorizationDAL.findByOrg.mockResolvedValue({ authorizations: [connectionRow], totalCount: 1 });

    const result = await service.listMcpConnections({ actor, offset: 0, limit: 20, search: "ava" });

    expect(permission.assert).toHaveBeenCalledWith({
      action: OrgPermissionActions.Read,
      subject: OrgPermissionSubjects.Settings
    });
    expect(oauthAuthorizationDAL.findByOrg).toHaveBeenCalledWith({
      orgId: "org-id",
      resource: OauthAuthorizationResource.Mcp,
      search: "ava",
      offset: 0,
      limit: 20
    });
    expect(result).toEqual({
      totalCount: 1,
      connections: [
        {
          id: connectionRow.sessionId,
          clientId: PUBLIC_CLIENT_ID,
          clientName: "Claude Code",
          scopes: ["secrets:describe"],
          createdAt: connectionRow.authorizedAt,
          lastUsedAt: connectionRow.lastUsedAt,
          isOrgMember: false,
          user: {
            id: "user-id",
            email: "ava@example.com",
            username: "ava@example.com",
            firstName: "Ava",
            lastName: "Chen"
          }
        }
      ]
    });
  });

  test("revoking needs permission to edit organization settings and deletes the session within this organization", async () => {
    const { service, permission, oauthAuthorizationDAL } = createService({ mcpEnabled: true });
    oauthAuthorizationDAL.findOneInOrg.mockResolvedValue(connectionRow);
    oauthAuthorizationDAL.deleteSessionInOrg.mockResolvedValue({ id: connectionRow.sessionId });

    const connection = await service.revokeMcpConnection({ actor, connectionId: connectionRow.sessionId });

    expect(permission.assert).toHaveBeenCalledWith({
      action: OrgPermissionActions.Edit,
      subject: OrgPermissionSubjects.Settings
    });
    expect(oauthAuthorizationDAL.deleteSessionInOrg).toHaveBeenCalledWith({
      orgId: "org-id",
      sessionId: connectionRow.sessionId,
      resource: OauthAuthorizationResource.Mcp
    });
    expect(connection).toMatchObject({ id: connectionRow.sessionId, clientName: "Claude Code" });
  });

  test("a connection outside this organization is not found, and nothing is deleted", async () => {
    const { service, oauthAuthorizationDAL } = createService({ mcpEnabled: true });
    oauthAuthorizationDAL.findOneInOrg.mockResolvedValue(undefined);

    await expect(service.revokeMcpConnection({ actor, connectionId: connectionRow.sessionId })).rejects.toThrow(
      new NotFoundError({ message: `MCP connection with ID '${connectionRow.sessionId}' not found` })
    );
    expect(oauthAuthorizationDAL.deleteSessionInOrg).not.toHaveBeenCalled();
  });

  test("a connection someone else revoked a moment ago is not found", async () => {
    const { service, oauthAuthorizationDAL } = createService({ mcpEnabled: true });
    oauthAuthorizationDAL.findOneInOrg.mockResolvedValue(connectionRow);
    oauthAuthorizationDAL.deleteSessionInOrg.mockResolvedValue(undefined);

    await expect(service.revokeMcpConnection({ actor, connectionId: connectionRow.sessionId })).rejects.toBeInstanceOf(
      NotFoundError
    );
  });
});

import { OrgPermissionActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { ForbiddenRequestError, NotFoundError } from "@app/lib/errors";

import { computePkceChallenge } from "./oauth-client-fns";
import { oauthClientServiceFactory } from "./oauth-client-service";
import { OauthAuthorizationResource, OauthGrantType } from "./oauth-client-types";
import { OauthTokenError, OauthTokenErrorCode } from "./oauth-token-error";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));
const config = vi.hoisted(() => ({
  SITE_URL: "https://app.example.com",
  MCP_SERVER_URL: undefined as string | undefined,
  AUTH_SECRET: "test-auth-secret",
  JWT_AUTH_LIFETIME: "1d",
  JWT_REFRESH_LIFETIME: "90d"
}));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => config }));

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
    revokeMySessionById: vi.fn()
  };
  const permission = { assert: vi.fn() };
  const oauthClientDAL = { findOne: vi.fn().mockResolvedValue(registeredClient) };
  const oauthAuthorizationDAL = {
    transaction: vi.fn((callback: (tx: unknown) => unknown) => callback("tx")),
    create: vi.fn(),
    insertIfMissing: vi.fn().mockResolvedValue(true),
    findByOrg: vi.fn(),
    findOneInOrg: vi.fn()
  };

  const service = oauthClientServiceFactory({
    oauthClientDAL,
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

  return { service, keyStore, tokenService, permission, oauthClientDAL, oauthAuthorizationDAL };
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

describe("MCP server served at MCP_SERVER_URL as well", () => {
  beforeEach(() => {
    config.MCP_SERVER_URL = "https://mcp.example.com/mcp";
  });
  afterEach(() => {
    config.MCP_SERVER_URL = undefined;
  });

  test.each([MCP_RESOURCE, "https://mcp.example.com/mcp"])(
    "consent for %s binds the code to that address",
    async (resource) => {
      const { service } = createService({ mcpEnabled: true });

      await expect(service.authorizeConsent(consent(`${resource}/`))).resolves.toMatchObject({ resource });
    }
  );

  test("consent for any other address is refused", async () => {
    const { service } = createService({ mcpEnabled: true });

    await expect(service.authorizeConsent(consent("https://other.example.com/mcp"))).rejects.toThrow(
      "Unsupported resource 'https://other.example.com/mcp'. Tokens can only be issued for the Infisical MCP server, 'https://mcp.example.com/mcp'."
    );
  });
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

  test("every MCP consent gets its own session, recorded as a connection in the same transaction", async () => {
    const { service, tokenService, oauthAuthorizationDAL } = createService({ mcpEnabled: true });

    await service.authorizeConsent(consent(MCP_RESOURCE));

    expect(tokenService.createUserTokenSession).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-id", userAgent: "Infisical OAuth - registered-client" }),
      "tx"
    );
    expect(oauthAuthorizationDAL.create).toHaveBeenCalledWith(
      {
        sessionId: "session-id",
        orgId: "org-id",
        clientName: "Acme Agent",
        scopes: ["secrets:describe"],
        resource: OauthAuthorizationResource.Mcp
      },
      "tx"
    );
    expect(tokenService.getUserTokenSession).not.toHaveBeenCalled();
  });

  test("a REST consent to an organization's own application reuses the user's session for it, but never an MCP one", async () => {
    const { service, tokenService, oauthAuthorizationDAL } = createService({ mcpEnabled: true });

    await service.authorizeConsent(consent());

    expect(tokenService.getUserTokenSession).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-id", userAgent: "Infisical OAuth - registered-client" }),
      undefined,
      { skipMcpSessions: true }
    );
    expect(tokenService.createUserTokenSession).not.toHaveBeenCalled();
    expect(oauthAuthorizationDAL.create).not.toHaveBeenCalled();
  });

  const exchangeMcpCode = (setup: ReturnType<typeof createService>) => {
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
        resource: MCP_RESOURCE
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

  test("exchanging an MCP code records nothing, since its consent already did", async () => {
    const setup = createService({ mcpEnabled: true });

    await exchangeMcpCode(setup);

    expect(setup.oauthAuthorizationDAL.create).not.toHaveBeenCalled();
    expect(setup.oauthAuthorizationDAL.insertIfMissing).not.toHaveBeenCalled();
  });

  test("exchanging a code reads its session from the primary, since consent may have just created it", async () => {
    const setup = createService({ mcpEnabled: true });

    await exchangeMcpCode(setup);

    expect(setup.tokenService.getUserTokenSessionById).toHaveBeenCalledWith("session-id", "user-id", {
      readFromPrimary: true
    });
  });

  const refresh = (service: ReturnType<typeof createService>["service"]) =>
    service.exchangeToken({
      grantType: OauthGrantType.RefreshToken,
      clientId: PUBLIC_CLIENT_ID,
      refreshToken: "refresh-token"
    } as never);

  const mockValidRefreshToken = (
    tokenService: ReturnType<typeof createService>["tokenService"],
    { aud, oauthClientId = PUBLIC_CLIENT_ID }: { aud?: string; oauthClientId?: string } = { aud: MCP_RESOURCE }
  ) => {
    tokenService.validateRefreshToken.mockResolvedValue({
      decodedToken: {
        authMethod: AuthMethod.EMAIL,
        userId: "user-id",
        organizationId: "org-id",
        oauthClientId,
        scopes: ["secrets:describe"],
        aud
      },
      tokenVersion: { id: "legacy-session-id", accessVersion: 1 },
      isGraceHit: false
    });
    tokenService.rotateRefreshToken.mockResolvedValue({ isGraceHit: false, updatedSession: { refreshVersion: 2 } });
  };

  test("a connection made before connections were recorded gets its row, named after its host, at its next refresh", async () => {
    const { service, tokenService, oauthAuthorizationDAL } = createService({ mcpEnabled: true });
    mockValidRefreshToken(tokenService);

    await refresh(service);

    expect(oauthAuthorizationDAL.insertIfMissing).toHaveBeenCalledWith({
      sessionId: "legacy-session-id",
      orgId: "org-id",
      clientName: "client.example.com",
      scopes: ["secrets:describe"],
      resource: OauthAuthorizationResource.Mcp
    });
  });

  test("refreshing a REST API token records nothing", async () => {
    const { service, tokenService, oauthAuthorizationDAL } = createService({ mcpEnabled: true });
    mockValidRefreshToken(tokenService, { aud: undefined });

    await refresh(service);

    expect(oauthAuthorizationDAL.insertIfMissing).not.toHaveBeenCalled();
  });

  test("an organization's own application gets its row at refresh, named after the application", async () => {
    const { service, tokenService, oauthClientDAL, oauthAuthorizationDAL } = createService({ mcpEnabled: true });
    oauthClientDAL.findOne.mockResolvedValue({
      ...registeredClient,
      accessTokenTTL: 3600,
      clientSecretHash: await crypto.hashing().createHash("client-secret", 4)
    });
    mockValidRefreshToken(tokenService, { aud: MCP_RESOURCE, oauthClientId: registeredClient.clientId });

    const tokens = await service.exchangeToken({
      grantType: OauthGrantType.RefreshToken,
      clientId: registeredClient.clientId,
      clientSecret: "client-secret",
      refreshToken: "refresh-token"
    } as never);

    expect(tokens).toHaveProperty("access_token");
    expect(oauthAuthorizationDAL.insertIfMissing).toHaveBeenCalledWith({
      sessionId: "legacy-session-id",
      orgId: "org-id",
      clientName: registeredClient.name,
      scopes: ["secrets:describe"],
      resource: OauthAuthorizationResource.Mcp
    });
  });
});

const actor = { org: { id: "org-id" } } as never;

const connectionRow = {
  id: "11111111-1111-4111-8111-111111111111",
  clientName: "Claude Code",
  scopes: ["secrets:describe"],
  sessionUserAgent: `Infisical OAuth - ${PUBLIC_CLIENT_ID}`,
  createdAt: new Date("2026-11-27T14:12:00Z"),
  lastUsedAt: new Date("2026-11-30T09:58:00Z"),
  userId: "user-id",
  email: "ava@example.com",
  username: "ava@example.com",
  firstName: "Ava",
  lastName: "Chen",
  isOrgMember: false
};

describe("Organization MCP connections", () => {
  test("listing needs permission to edit organization settings and only returns this organization's MCP connections", async () => {
    const { service, permission, oauthAuthorizationDAL } = createService({ mcpEnabled: true });
    oauthAuthorizationDAL.findByOrg.mockResolvedValue({ authorizations: [connectionRow], totalCount: 1 });

    const result = await service.listMcpConnections({ actor, offset: 0, limit: 20, search: "ava" });

    expect(permission.assert).toHaveBeenCalledWith({
      action: OrgPermissionActions.Edit,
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
          id: connectionRow.id,
          clientId: PUBLIC_CLIENT_ID,
          clientName: "Claude Code",
          scopes: ["secrets:describe"],
          createdAt: connectionRow.createdAt,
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

  test("revoking needs permission to edit organization settings and deletes the connection's session", async () => {
    const { service, permission, oauthAuthorizationDAL, tokenService } = createService({ mcpEnabled: true });
    oauthAuthorizationDAL.findOneInOrg.mockResolvedValue(connectionRow);
    tokenService.revokeMySessionById.mockResolvedValue([{ id: connectionRow.id }]);

    const connection = await service.revokeMcpConnection({ actor, connectionId: connectionRow.id });

    expect(permission.assert).toHaveBeenCalledWith({
      action: OrgPermissionActions.Edit,
      subject: OrgPermissionSubjects.Settings
    });
    expect(oauthAuthorizationDAL.findOneInOrg).toHaveBeenCalledWith({
      orgId: "org-id",
      sessionId: connectionRow.id,
      resource: OauthAuthorizationResource.Mcp
    });
    expect(tokenService.revokeMySessionById).toHaveBeenCalledWith("user-id", connectionRow.id);
    expect(connection).toMatchObject({ id: connectionRow.id, clientName: "Claude Code" });
  });

  test.each([
    { case: "isn't in this organization", row: undefined, deleted: [] },
    { case: "was revoked a moment ago", row: connectionRow, deleted: [] }
  ])("a connection that $case is not found", async ({ row, deleted }) => {
    const { service, oauthAuthorizationDAL, tokenService } = createService({ mcpEnabled: true });
    oauthAuthorizationDAL.findOneInOrg.mockResolvedValue(row);
    tokenService.revokeMySessionById.mockResolvedValue(deleted);

    await expect(service.revokeMcpConnection({ actor, connectionId: connectionRow.id })).rejects.toThrow(
      new NotFoundError({ message: `MCP connection with ID '${connectionRow.id}' not found` })
    );
  });
});

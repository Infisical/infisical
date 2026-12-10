import { OrgPermissionActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError, ForbiddenRequestError, NotFoundError, UnauthorizedError } from "@app/lib/errors";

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

const createService = ({
  mcpEnabled,
  oauthResourceProviders = {}
}: {
  mcpEnabled: boolean;
  oauthResourceProviders?: Record<string, unknown>;
}) => {
  const org = { id: "org-id", name: "Acme Corp", rootOrgId: null, mcpEnabled, enforceMfa: false };
  const keyStore = { setItemWithExpiry: vi.fn(), getItem: vi.fn(), deleteItem: vi.fn() };
  const tokenService = {
    getUserTokenSession: vi.fn().mockResolvedValue({ id: "session-id" }),
    createUserTokenSession: vi.fn().mockResolvedValue({ id: "session-id" }),
    getUserTokenSessionById: vi.fn(),
    validateRefreshToken: vi.fn(),
    validateRefreshTokenAccess: vi.fn(),
    rotateRefreshToken: vi.fn(),
    revokeMySessionById: vi.fn().mockResolvedValue([{ id: "session-id" }]),
    fnValidateJwtIdentity: vi.fn(),
    markSessionUsed: vi.fn().mockResolvedValue(undefined)
  };
  const permission = { assert: vi.fn() };
  const oauthClientDAL = { findOne: vi.fn().mockResolvedValue(registeredClient) };
  const oauthAuthorizationDAL = {
    transaction: vi.fn((callback: (tx: unknown) => unknown) => callback("tx")),
    create: vi.fn(),
    insertIfMissing: vi.fn().mockResolvedValue(true),
    findByOrg: vi.fn(),
    findOneInOrg: vi.fn(),
    findOne: vi.fn().mockResolvedValue(undefined)
  };

  const ssoSessionService = { findSsoSessionRefusal: vi.fn().mockResolvedValue(null) };
  const blocklistService = { findBlock: vi.fn().mockReturnValue(null) };
  const service = oauthClientServiceFactory({
    oauthClientDAL,
    oauthAuthorizationDAL,
    oauthResourceProviders,
    actorContextService: {
      forPrincipal: vi.fn().mockResolvedValue({ org: { id: org.id, rootOrgId: org.rootOrgId ?? org.id } })
    },
    ssoSessionService,
    blocklistService,
    orgPermissionService: { getOrgPermission: vi.fn().mockResolvedValue(permission) },
    keyStore,
    tokenService,
    orgDAL: { findById: vi.fn().mockResolvedValue(org), findEffectiveOrgMembership: vi.fn() },
    userDAL: { findById: vi.fn().mockResolvedValue({ id: "user-id", isMfaEnabled: false }) },
    oidcConfigDAL: { findOne: vi.fn() },
    userAliasDAL: { findOne: vi.fn() },
    auditLogService: { createAuditLog: vi.fn() }
  } as never);

  return {
    service,
    keyStore,
    tokenService,
    permission,
    oauthClientDAL,
    oauthAuthorizationDAL,
    ssoSessionService,
    blocklistService
  };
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

const AV_RESOURCE = "https://mcp.acme.com/mcp";

describe("Resources a product serves (Agent Vault MCP endpoint)", () => {
  beforeAll(async () => {
    process.env.FIPS_ENABLED = "false";
    await crypto.initialize(async () => null);
  });

  afterAll(() => {
    delete process.env.FIPS_ENABLED;
  });

  const createAvService = (checkRefresh = vi.fn().mockResolvedValue({ refused: false })) => {
    const provider = { checkRefresh };
    const setup = createService({
      mcpEnabled: false,
      oauthResourceProviders: { [OauthAuthorizationResource.AgentVaultMcp]: provider }
    });
    return { ...setup, provider };
  };

  const resourceConsent = (overrides: Record<string, unknown> = {}) => ({
    clientId: registeredClient.clientId,
    redirectUri: REDIRECT_URI,
    state: "state-1",
    codeChallenge: computePkceChallenge("a".repeat(43)),
    codeChallengeMethod: "S256" as const,
    orgId: "org-id",
    userId: "user-id",
    authMethod: AuthMethod.EMAIL,
    ip: "203.0.113.1",
    kind: OauthAuthorizationResource.AgentVaultMcp as const,
    resourceUrl: AV_RESOURCE,
    recordConsent: vi.fn().mockResolvedValue(undefined),
    ...overrides
  });

  test("core's /authorize still refuses an Agent Vault proxy URL, which has its own authorize route", async () => {
    const { service } = createAvService();

    await expect(
      service.getAuthorizeInfo({
        clientId: registeredClient.clientId,
        redirectUri: REDIRECT_URI,
        resource: AV_RESOURCE
      })
    ).rejects.toThrow(
      new BadRequestError({
        message: `Unsupported resource '${AV_RESOURCE}'. Tokens can only be issued for the Infisical MCP server, '${MCP_RESOURCE}'.`
      })
    );
  });

  test("core's consent page refuses a product resource", async () => {
    const { service } = createAvService();

    await expect(service.authorizeConsent({ ...consent(AV_RESOURCE), scope: "secrets:describe" })).rejects.toThrow(
      `Unsupported resource '${AV_RESOURCE}'`
    );
  });

  test("consent records the sign-in and the product's row in one transaction, and the code carries the resource kind", async () => {
    const { service, tokenService, oauthAuthorizationDAL, keyStore } = createAvService();
    const dto = resourceConsent();

    const { callbackUrl } = await service.authorizeResourceConsent(dto);

    expect(tokenService.createUserTokenSession).toHaveBeenCalledWith(expect.anything(), "tx");
    expect(oauthAuthorizationDAL.create).toHaveBeenCalledWith(
      {
        sessionId: "session-id",
        orgId: "org-id",
        clientName: "Acme Agent",
        scopes: [],
        resource: OauthAuthorizationResource.AgentVaultMcp
      },
      "tx"
    );
    expect(dto.recordConsent).toHaveBeenCalledWith({
      tx: "tx",
      tokenSessionId: "session-id",
      clientId: registeredClient.clientId,
      clientName: "Acme Agent"
    });
    const payload = JSON.parse(keyStore.setItemWithExpiry.mock.calls[0][2] as string) as Record<string, unknown>;
    expect(payload).toMatchObject({ resource: AV_RESOURCE, resourceKind: "agent-vault-mcp", scopes: [] });
    const url = new URL(callbackUrl);
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.searchParams.has("iss")).toBe(false);
  });

  test("Deny sends access_denied and the state back, and nothing else", async () => {
    const { service } = createAvService();

    const url = new URL(
      await service.getResourceDenyUrl({
        clientId: registeredClient.clientId,
        redirectUri: REDIRECT_URI,
        state: "state-1"
      })
    );

    expect([...url.searchParams.entries()]).toEqual([
      ["error", "access_denied"],
      ["state", "state-1"]
    ]);
  });

  test("a registered application can only be authorized in its own organization", async () => {
    const { service, keyStore } = createAvService();

    await expect(service.authorizeResourceConsent(resourceConsent({ orgId: "other-org-id" }))).rejects.toThrow(
      "This application belongs to another organization and can only be authorized there."
    );
    expect(keyStore.setItemWithExpiry).not.toHaveBeenCalled();
  });

  test("consent refuses a resource URL that isn't canonical", async () => {
    const { service } = createAvService();

    await expect(
      service.authorizeResourceConsent(resourceConsent({ resourceUrl: "https://MCP.acme.com/mcp/" }))
    ).rejects.toThrow("The resource URL is not in canonical form.");
  });

  const exchangeAvCode = (setup: ReturnType<typeof createAvService>) => {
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
        scopes: [],
        resource: AV_RESOURCE,
        resourceKind: OauthAuthorizationResource.AgentVaultMcp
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

  test("the code exchange signs the resource kind and audience, and ignores the organization's Infisical MCP switch", async () => {
    const setup = createAvService();

    const tokens = (await exchangeAvCode(setup)) as { access_token: string; refresh_token?: string };

    const claims = crypto.jwt().decode(tokens.access_token) as Record<string, unknown>;
    expect(claims).toMatchObject({ aud: AV_RESOURCE, oauthResourceKind: "agent-vault-mcp", scopes: [] });
    expect(crypto.jwt().decode(tokens.refresh_token as string)).toMatchObject({ oauthResourceKind: "agent-vault-mcp" });
  });

  const mockAvRefreshToken = (
    setup: ReturnType<typeof createAvService>,
    { oauthResourceKind, aud = AV_RESOURCE }: { oauthResourceKind?: string; aud?: string | null } = {
      oauthResourceKind: "agent-vault-mcp"
    }
  ) => {
    setup.tokenService.validateRefreshToken.mockResolvedValue({
      decodedToken: {
        authMethod: AuthMethod.EMAIL,
        userId: "user-id",
        organizationId: "org-id",
        oauthClientId: PUBLIC_CLIENT_ID,
        scopes: [],
        aud: aud ?? undefined,
        oauthResourceKind
      },
      tokenVersion: { id: "session-id", accessVersion: 1 },
      isGraceHit: false
    });
    setup.tokenService.rotateRefreshToken.mockResolvedValue({
      isGraceHit: false,
      updatedSession: { refreshVersion: 2 }
    });
  };

  const refreshAv = (setup: ReturnType<typeof createAvService>) =>
    setup.service.exchangeToken({
      grantType: OauthGrantType.RefreshToken,
      clientId: PUBLIC_CLIENT_ID,
      refreshToken: "refresh-token"
    } as never);

  test("a refresh asks the product, keeps the resource kind and never records an Infisical MCP connection", async () => {
    const setup = createAvService();
    mockAvRefreshToken(setup);
    setup.oauthAuthorizationDAL.findOne.mockResolvedValue({
      sessionId: "session-id",
      orgId: "org-id",
      resource: OauthAuthorizationResource.AgentVaultMcp
    });

    const tokens = (await refreshAv(setup)) as { access_token: string };

    expect(setup.provider.checkRefresh).toHaveBeenCalledWith({
      resourceUrl: AV_RESOURCE,
      orgId: "org-id",
      userId: "user-id",
      tokenSessionId: "session-id"
    });
    expect(setup.oauthAuthorizationDAL.insertIfMissing).not.toHaveBeenCalled();
    expect(crypto.jwt().decode(tokens.access_token)).toMatchObject({ oauthResourceKind: "agent-vault-mcp" });
  });

  test("a token that lost its claim on an older pod is re-stamped from the authorization row", async () => {
    const setup = createAvService();
    mockAvRefreshToken(setup, {});
    setup.oauthAuthorizationDAL.findOne.mockResolvedValue({
      sessionId: "session-id",
      orgId: "org-id",
      resource: OauthAuthorizationResource.AgentVaultMcp
    });

    const tokens = (await refreshAv(setup)) as { access_token: string };

    expect(setup.oauthAuthorizationDAL.findOne).toHaveBeenCalledWith({ sessionId: "session-id" }, "tx");
    expect(setup.provider.checkRefresh).toHaveBeenCalledTimes(1);
    expect(setup.oauthAuthorizationDAL.insertIfMissing).not.toHaveBeenCalled();
    expect(crypto.jwt().decode(tokens.access_token)).toMatchObject({ oauthResourceKind: "agent-vault-mcp" });
  });

  test.each([MCP_RESOURCE, "https://APP.example.com/api/mcp/"])(
    "refreshing an Infisical MCP token (aud %s) reads no authorization row and never asks the product",
    async (aud) => {
      const setup = createAvService();
      mockAvRefreshToken(setup, { aud });

      const tokens = (await refreshAv(setup)) as { access_token: string };

      expect(setup.oauthAuthorizationDAL.findOne).not.toHaveBeenCalled();
      expect(setup.provider.checkRefresh).not.toHaveBeenCalled();
      expect(setup.oauthAuthorizationDAL.insertIfMissing).toHaveBeenCalled();
      expect(crypto.jwt().decode(tokens.access_token)).not.toHaveProperty("oauthResourceKind");
    }
  );

  test("refreshing a REST API token reads no authorization row", async () => {
    const setup = createAvService();
    mockAvRefreshToken(setup, { aud: null });

    await refreshAv(setup);

    expect(setup.oauthAuthorizationDAL.findOne).not.toHaveBeenCalled();
    expect(setup.provider.checkRefresh).not.toHaveBeenCalled();
  });

  test("a refresh the product refuses ends the sign-in", async () => {
    const setup = createAvService(vi.fn().mockResolvedValue({ refused: true, reason: "The proxy's URL changed." }));
    mockAvRefreshToken(setup);
    setup.oauthAuthorizationDAL.findOne.mockResolvedValue({
      sessionId: "session-id",
      orgId: "org-id",
      resource: OauthAuthorizationResource.AgentVaultMcp
    });

    await expect(refreshAv(setup)).rejects.toThrow("The proxy's URL changed.");
    expect(setup.tokenService.revokeMySessionById).toHaveBeenCalledWith("user-id", "session-id");
    expect(setup.tokenService.rotateRefreshToken).not.toHaveBeenCalled();
  });

  test("a product error during refresh fails only that refresh and signs nobody out", async () => {
    const setup = createAvService(vi.fn().mockRejectedValue(new Error("connection terminated")));
    mockAvRefreshToken(setup);
    setup.oauthAuthorizationDAL.findOne.mockResolvedValue({
      sessionId: "session-id",
      orgId: "org-id",
      resource: OauthAuthorizationResource.AgentVaultMcp
    });

    await expect(refreshAv(setup)).rejects.toThrow("connection terminated");
    expect(setup.tokenService.revokeMySessionById).not.toHaveBeenCalled();
  });

  test("a refresh reads the authorization row once, on the primary, so one made a moment ago is found", async () => {
    const setup = createAvService();
    mockAvRefreshToken(setup);
    setup.oauthAuthorizationDAL.findOne.mockImplementation(async (_filter: unknown, tx?: unknown) =>
      tx ? { sessionId: "session-id", orgId: "org-id", resource: OauthAuthorizationResource.AgentVaultMcp } : undefined
    );

    const tokens = (await refreshAv(setup)) as { access_token: string };

    expect(setup.oauthAuthorizationDAL.findOne).toHaveBeenCalledTimes(1);
    expect(setup.oauthAuthorizationDAL.findOne).toHaveBeenCalledWith({ sessionId: "session-id" }, "tx");
    expect(setup.tokenService.revokeMySessionById).not.toHaveBeenCalled();
    expect(crypto.jwt().decode(tokens.access_token)).toMatchObject({ oauthResourceKind: "agent-vault-mcp" });
  });

  test("a token claiming a product resource whose authorization row is gone can't refresh", async () => {
    const setup = createAvService();
    mockAvRefreshToken(setup);

    await expect(refreshAv(setup)).rejects.toThrow("This session is no longer valid. Sign in again.");
    expect(setup.oauthAuthorizationDAL.insertIfMissing).not.toHaveBeenCalled();
  });

  describe("verifyResourceAccessToken", () => {
    const sign = (claims: Record<string, unknown>) =>
      crypto.jwt().sign(
        {
          authTokenType: "accessToken",
          authMethod: AuthMethod.EMAIL,
          userId: "user-id",
          tokenVersionId: "session-id",
          accessVersion: 1,
          organizationId: "org-id",
          oauthClientId: PUBLIC_CLIENT_ID,
          scopes: [],
          aud: AV_RESOURCE,
          oauthResourceKind: "agent-vault-mcp",
          ...claims
        },
        "test-auth-secret",
        { expiresIn: 3600 }
      );

    const verify = (setup: ReturnType<typeof createAvService>, accessToken: string, orgId = "org-id") =>
      setup.service.verifyResourceAccessToken({
        accessToken,
        kind: OauthAuthorizationResource.AgentVaultMcp,
        orgId,
        resourceUrl: AV_RESOURCE
      });

    const withValidSession = (setup: ReturnType<typeof createAvService>) => {
      setup.tokenService.fnValidateJwtIdentity.mockResolvedValue({
        user: { id: "user-id" },
        tokenVersionId: "session-id",
        sessionLastUsed: new Date(0)
      });
      setup.oauthAuthorizationDAL.findOne.mockResolvedValue({
        sessionId: "session-id",
        orgId: "org-id",
        resource: OauthAuthorizationResource.AgentVaultMcp
      });
    };

    test("accepts a live token for this resource and organization", async () => {
      const setup = createAvService();
      withValidSession(setup);

      await expect(verify(setup, sign({}))).resolves.toMatchObject({
        userId: "user-id",
        tokenSessionId: "session-id",
        oauthClientId: PUBLIC_CLIENT_ID
      });
      expect(setup.tokenService.markSessionUsed).toHaveBeenCalled();
    });

    test.each([
      ["another proxy's URL", { aud: "https://other.acme.com/mcp" }, "org-id"],
      ["another organization", {}, "other-org-id"],
      ["Infisical's own MCP server", { aud: MCP_RESOURCE, oauthResourceKind: undefined }, "org-id"],
      ["a refresh token", { authTokenType: "refreshToken" }, "org-id"]
    ])("refuses a token for %s with a plain 401", async (_label, claims, orgId) => {
      const setup = createAvService();
      withValidSession(setup);

      const result = verify(setup, sign(claims), orgId);
      await expect(result).rejects.toBeInstanceOf(UnauthorizedError);
      await expect(result).rejects.toMatchObject({ name: "UnauthorizedError" });
    });

    test("refuses a forged token", async () => {
      const setup = createAvService();
      const forged = crypto.jwt().sign({ aud: AV_RESOURCE }, "not-the-secret");

      await expect(verify(setup, forged)).rejects.toMatchObject({ name: "UnauthorizedError" });
    });

    test("retries on the primary when the replica hasn't seen a new sign-in yet", async () => {
      const setup = createAvService();
      withValidSession(setup);
      setup.tokenService.fnValidateJwtIdentity.mockRejectedValueOnce(
        new UnauthorizedError({ name: "InvalidToken", message: "Your session is no longer valid" })
      );

      await expect(verify(setup, sign({}))).resolves.toMatchObject({ userId: "user-id" });
      expect(setup.tokenService.fnValidateJwtIdentity).toHaveBeenLastCalledWith(expect.anything(), {
        readFromPrimary: true
      });
    });

    test("reads the authorization row on the primary when the replica has the session but not yet the row", async () => {
      const setup = createAvService();
      withValidSession(setup);
      setup.oauthAuthorizationDAL.findOne.mockImplementation(async (_filter: unknown, tx?: unknown) =>
        tx
          ? { sessionId: "session-id", orgId: "org-id", resource: OauthAuthorizationResource.AgentVaultMcp }
          : undefined
      );

      await expect(verify(setup, sign({}))).resolves.toMatchObject({ userId: "user-id" });
      expect(setup.oauthAuthorizationDAL.findOne).toHaveBeenLastCalledWith({ sessionId: "session-id" }, "tx");
    });

    test("turns a membership refusal into a plain 401", async () => {
      const setup = createAvService();
      withValidSession(setup);
      setup.tokenService.fnValidateJwtIdentity.mockRejectedValue(
        new ForbiddenRequestError({ message: "User organization membership is inactive" })
      );

      await expect(verify(setup, sign({}))).rejects.toMatchObject({
        name: "UnauthorizedError",
        message: "Sign-in refused: User organization membership is inactive"
      });
    });

    test("refuses with a plain 401 when the organization's sign-in policy no longer allows the sign-in", async () => {
      const setup = createAvService();
      withValidSession(setup);
      setup.ssoSessionService.findSsoSessionRefusal.mockResolvedValue({
        name: "SsoRequired",
        message: "Organization authentication is enforced."
      });

      await expect(verify(setup, sign({}))).rejects.toMatchObject({
        name: "UnauthorizedError",
        message:
          "This organization requires you to sign in with its SSO. Connect the app again and sign in through your organization's SSO."
      });
      expect(setup.tokenService.markSessionUsed).not.toHaveBeenCalled();
    });

    test("refuses a blocked user's token with the API's AccountBlocked refusal", async () => {
      const setup = createAvService();
      withValidSession(setup);
      setup.blocklistService.findBlock.mockReturnValue({ scope: "user", message: "This account has been blocked." });

      await expect(verify(setup, sign({}))).rejects.toMatchObject({
        name: "AccountBlocked",
        message: "This account has been blocked."
      });
      expect(setup.blocklistService.findBlock).toHaveBeenCalledWith({
        orgIds: ["org-id", "org-id"],
        userId: "user-id",
        email: null
      });
      expect(setup.tokenService.markSessionUsed).not.toHaveBeenCalled();
    });

    test("refuses a token whose authorization row was recorded for another organization", async () => {
      const setup = createAvService();
      withValidSession(setup);
      setup.oauthAuthorizationDAL.findOne.mockResolvedValue({
        sessionId: "session-id",
        orgId: "other-org-id",
        resource: OauthAuthorizationResource.AgentVaultMcp
      });

      await expect(verify(setup, sign({}))).rejects.toMatchObject({ name: "UnauthorizedError" });
    });
  });
});

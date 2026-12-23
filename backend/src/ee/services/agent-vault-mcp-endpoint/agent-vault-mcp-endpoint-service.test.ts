import { describe, expect, test, vi } from "vitest";

import { PgSqlLock } from "@app/keystore/keystore";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";

import {
  AgentVaultMcpAuthorizationRefusal,
  agentVaultMcpEndpointServiceFactory
} from "./agent-vault-mcp-endpoint-service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const ORG_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ORG_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PUBLIC_URL = "https://mcp.example.com";
const RESOURCE = `${PUBLIC_URL}/mcp`;
const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";

const proxyIn = (orgId: string, overrides: Record<string, unknown> = {}) => ({
  id: `proxy-${orgId}`,
  name: "prod-proxy",
  projectId: `project-${orgId}`,
  projectName: "Payments",
  orgId,
  rootOrgId: orgId,
  publicUrl: PUBLIC_URL,
  hosting: "self-hosted",
  enabled: true,
  ...overrides
});

const ctxIn = (orgId: string, rootOrgId = orgId) =>
  ({ principal: { type: "user", id: "user-1" }, org: { id: orgId, rootOrgId } }) as never;

const setup = ({
  userOrgs = [{ id: ORG_A, name: "Acme" }],
  proxies = [proxyIn(ORG_A)],
  clientOrgId = null as string | null,
  canUseSessions = true,
  isMember = true,
  lockedProxy = undefined as Record<string, unknown> | undefined,
  services = [] as Record<string, unknown>[],
  allowedApps = undefined as Record<string, unknown> | undefined,
  allowedAppsInTx = undefined as Record<string, unknown> | undefined
} = {}) => {
  const calls: string[] = [];
  const tx = {
    raw: vi.fn(async (sql: string) => {
      calls.push(sql);
    })
  };
  const findMcpGatewaysByPublicUrlInOrgs = vi.fn(async ({ orgIds }: { orgIds: string[] }) =>
    proxies.filter((proxy) => orgIds.includes(proxy.orgId))
  );
  const createWithId = vi.fn(async () => ({}));
  const findMcpGatewayForShare = vi.fn(async () => {
    calls.push("lock gateway");
    return lockedProxy ?? proxies[0];
  });
  const findByProjectId = vi.fn(async (_projectId: string, opts?: { tx?: unknown }) =>
    opts?.tx ? (allowedAppsInTx ?? allowedApps) : allowedApps
  );
  const kmsWrap = vi.fn(async () => Buffer.from("wrapped"));
  const authorizeResourceConsent = vi.fn(async (dto: { recordSignIn: (args: unknown) => Promise<void> }) => {
    await dto.recordSignIn({ tokenSessionId: "ts-1", clientId: CLAUDE, clientName: "Claude" });
    return {
      callbackUrl: "https://claude.ai/cb?code=x",
      clientId: CLAUDE,
      clientName: "Claude",
      tokenSessionId: "ts-1"
    };
  });
  const getAccessBundlePermission = vi.fn(async () => {
    if (!isMember) throw Object.assign(new Error("not a member"), { name: "ProjectMembershipNotFound" });
    return { permission: { can: () => canUseSessions }, accessBundleIds: null };
  });
  const service = agentVaultMcpEndpointServiceFactory({
    oauthResourceService: {
      getResourceClient: async () => ({
        clientId: CLAUDE,
        name: "Claude",
        host: clientOrgId ? null : "claude.ai",
        orgId: clientOrgId
      }),
      getResourceDenyUrl: async () => "https://claude.ai/cb?error=access_denied",
      authorizeResourceConsent: authorizeResourceConsent as never
    },
    agentVaultProxyDAL: {
      findMcpGatewaysByPublicUrlInOrgs,
      findMcpGatewayForShare,
      findMemberRootOrgs: async () => userOrgs
    } as never,
    agentVaultSessionDAL: {
      createWithId,
      transaction: async (work: (t: unknown) => Promise<unknown>) => work(tx)
    } as never,
    agentVaultResolveDAL: { findOwnerServices: async () => services } as never,
    agentVaultPersonalValueDAL: { findForResolve: async () => [] } as never,
    agentVaultAllowedAppConfigDAL: { findByProjectId } as never,
    accessBundlePermissionService: { getAccessBundlePermission } as never,
    kmsDataKeyService: { wrapKey: kmsWrap } as never
  });
  return {
    service,
    calls,
    tx,
    findMcpGatewaysByPublicUrlInOrgs,
    createWithId,
    authorizeResourceConsent,
    findMcpGatewayForShare,
    findByProjectId,
    kmsWrap
  };
};

const request = (overrides: Record<string, unknown> = {}) => ({
  ctx: ctxIn(ORG_A),
  userId: "user-1",
  clientId: CLAUDE,
  redirectUri: "https://claude.ai/cb",
  resource: RESOURCE,
  ...overrides
});

describe("authorization request", () => {
  test("names the project, MCP gateway and services in the session's own org", async () => {
    const { service } = setup();
    const result = await service.getAuthorizationRequest(request());
    expect(result.refusal).toBeNull();
    expect(result).toMatchObject({
      organization: { id: ORG_A, name: "Acme" },
      project: { name: "Payments" },
      mcpGateway: { name: "prod-proxy", publicUrl: PUBLIC_URL, mcpUrl: `${PUBLIC_URL}/mcp` },
      app: { name: "Claude", host: "claude.ai", key: "claude" }
    });
  });

  test("lists pass-through services as available and legacy SSE servers as not", async () => {
    const service = (id: string, overrides: Record<string, unknown>) => ({
      id,
      name: id,
      type: "mcp",
      hostPattern: null,
      memberProvidedFields: null,
      credentialType: "bearer",
      config: { serverUrl: "https://mcp.vendor.com/mcp", transport: "streamable-http" },
      ...overrides
    });
    const { service: endpoint } = setup({
      services: [
        service("passthrough", { credentialType: "passthrough" }),
        service("legacy", { config: { serverUrl: "https://mcp.vendor.com/sse", transport: "sse" } })
      ]
    });
    const result = await endpoint.getAuthorizationRequest(request());
    expect(result).toMatchObject({
      services: [
        {
          id: "passthrough",
          credentialType: "passthrough",
          serverUrl: "https://mcp.vendor.com/mcp",
          mcpAvailability: "available"
        },
        {
          id: "legacy",
          credentialType: "bearer",
          serverUrl: "https://mcp.vendor.com/sse",
          mcpAvailability: "unsupportedTransport"
        }
      ]
    });
  });

  test("lists a database with its host and database rather than a server URL", async () => {
    const { service: endpoint } = setup({
      services: [
        {
          id: "orders",
          name: "orders",
          type: "postgres",
          hostPattern: null,
          memberProvidedFields: null,
          credentialType: "basic",
          config: { host: "db.internal", port: 5432, database: "app", tls: { enabled: true, verify: true } }
        },
        {
          id: "docs",
          name: "docs",
          type: "mcp",
          hostPattern: "mcp.vendor.com",
          memberProvidedFields: null,
          credentialType: "bearer",
          config: { serverUrl: "https://mcp.vendor.com/mcp", transport: "streamable-http" }
        }
      ]
    });
    const result = await endpoint.getAuthorizationRequest(request());
    expect(result).toMatchObject({ refusal: null });
    expect("services" in result ? result.services : undefined).toEqual([
      expect.objectContaining({
        id: "orders",
        type: "postgres",
        serverUrl: null,
        host: "db.internal",
        database: "app",
        mcpAvailability: "available"
      }),
      expect.objectContaining({
        id: "docs",
        type: "mcp",
        serverUrl: "https://mcp.vendor.com/mcp",
        host: null,
        database: null
      })
    ]);
  });

  test("looks the URL up only in the user's orgs", async () => {
    const { service, findMcpGatewaysByPublicUrlInOrgs } = setup({ proxies: [proxyIn(ORG_B)] });
    const result = await service.getAuthorizationRequest(request());
    expect(findMcpGatewaysByPublicUrlInOrgs).toHaveBeenCalledWith(expect.objectContaining({ orgIds: [ORG_A] }));
    expect(result.refusal?.code).toBe(AgentVaultMcpAuthorizationRefusal.NotInOrg);
    expect(JSON.stringify(result)).not.toContain("Payments");
  });

  test("a registered app is looked up only in its own org", async () => {
    const { service, findMcpGatewaysByPublicUrlInOrgs } = setup({
      userOrgs: [
        { id: ORG_A, name: "Acme" },
        { id: ORG_B, name: "Beta" }
      ],
      clientOrgId: ORG_B
    });
    const result = await service.getAuthorizationRequest(request());
    expect(findMcpGatewaysByPublicUrlInOrgs).toHaveBeenCalledWith(expect.objectContaining({ orgIds: [ORG_B] }));
    expect(result.refusal?.code).toBe(AgentVaultMcpAuthorizationRefusal.NotInOrg);
  });

  test("a match in another of the user's orgs names only that org", async () => {
    const { service } = setup({
      userOrgs: [
        { id: ORG_A, name: "Acme" },
        { id: ORG_B, name: "Beta" }
      ],
      proxies: [proxyIn(ORG_B)]
    });
    const result = await service.getAuthorizationRequest(request());
    expect(result.refusal?.code).toBe(AgentVaultMcpAuthorizationRefusal.SwitchOrg);
    expect(result.organization).toEqual({ id: ORG_B, name: "Beta" });
    expect(result).not.toHaveProperty("project");
    expect(result).not.toHaveProperty("mcpGateway");
  });

  test("matches in several orgs ask the user to choose", async () => {
    const { service } = setup({
      userOrgs: [
        { id: ORG_A, name: "Acme" },
        { id: ORG_B, name: "Beta" }
      ],
      proxies: [proxyIn(ORG_A), proxyIn(ORG_B)]
    });
    const result = await service.getAuthorizationRequest(request());
    expect(result.refusal?.code).toBe(AgentVaultMcpAuthorizationRefusal.ChooseOrg);
    expect(result).toHaveProperty("organizations", [
      { id: ORG_A, name: "Acme" },
      { id: ORG_B, name: "Beta" }
    ]);
  });

  test("a non-member is refused without naming the project", async () => {
    const { service } = setup({ isMember: false });
    const result = await service.getAuthorizationRequest(request());
    expect(result.refusal?.code).toBe(AgentVaultMcpAuthorizationRefusal.NotAMember);
    expect(result).not.toHaveProperty("project");
  });

  test("two MCP gateways at the URL in one org pick neither", async () => {
    const { service } = setup({ proxies: [proxyIn(ORG_A), proxyIn(ORG_A, { id: "proxy-2" })] });
    const result = await service.getAuthorizationRequest(request());
    expect(result.refusal?.code).toBe(AgentVaultMcpAuthorizationRefusal.NotInOrg);
  });

  test("a blocked app is refused after the membership check, naming the project and the app", async () => {
    const { service } = setup({ allowedApps: { apps: { claude: false }, allowOtherApps: true } });
    const result = await service.getAuthorizationRequest(request());
    expect(result.refusal).toEqual({
      code: AgentVaultMcpAuthorizationRefusal.AppNotAllowed,
      message: "Project Payments doesn't allow Claude. Ask a project admin if you need it."
    });
    expect(result).not.toHaveProperty("services");

    const outsider = setup({ isMember: false, allowedApps: { apps: { claude: false }, allowOtherApps: true } });
    expect((await outsider.service.getAuthorizationRequest(request())).refusal?.code).toBe(
      AgentVaultMcpAuthorizationRefusal.NotAMember
    );
  });

  test("an app no saved config mentions follows other apps", async () => {
    const { service } = setup({ allowedApps: { apps: {}, allowOtherApps: false } });
    const result = await service.getAuthorizationRequest(request());
    expect(result.refusal?.code).toBe(AgentVaultMcpAuthorizationRefusal.AppNotAllowed);
  });

  test("a session in a sub-org of the MCP gateway's org is asked to switch to the parent", async () => {
    const { service } = setup();
    const result = await service.getAuthorizationRequest(request({ ctx: ctxIn("sub-org", ORG_A) }));
    expect(result.refusal?.code).toBe(AgentVaultMcpAuthorizationRefusal.SubOrg);
  });
});

describe("authorization", () => {
  const submit = (overrides: Record<string, unknown> = {}) => ({
    ...request(),
    state: "s",
    codeChallenge: "c".repeat(43),
    codeChallengeMethod: "S256" as const,
    orgId: ORG_A,
    projectId: `project-${ORG_A}`,
    actorName: "Ada",
    actorEmail: "ada@example.com",
    authMethod: AuthMethod.EMAIL,
    ip: "127.0.0.1",
    ...overrides
  });

  test("inserts an MCP session in core's transaction, after locking the MCP gateway's row", async () => {
    const { service, createWithId, authorizeResourceConsent, findMcpGatewayForShare, tx } = setup();
    const result = await service.submitAuthorization(submit());
    expect(result.callbackUrl).toContain("code=x");
    expect(authorizeResourceConsent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "agent-vault-mcp", resourceUrl: RESOURCE, orgId: ORG_A })
    );
    expect(findMcpGatewayForShare).toHaveBeenCalledWith(`proxy-${ORG_A}`, tx);
    expect(createWithId).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "app",
        tokenHash: null,
        serviceScope: "all",
        oauthTokenSessionId: "ts-1",
        mcpGatewayId: `proxy-${ORG_A}`,
        oauthClientId: CLAUDE,
        oauthClientName: "Claude",
        userId: "user-1",
        projectId: `project-${ORG_A}`
      }),
      tx
    );
  });

  test("records the sign-in under the project's allowed-apps lock, held shared, before locking the MCP gateway", async () => {
    const { service, calls, tx, findByProjectId } = setup();
    await service.submitAuthorization(submit());
    expect(calls).toEqual(["SELECT pg_advisory_xact_lock_shared(?)", "lock gateway"]);
    expect(tx.raw).toHaveBeenCalledWith("SELECT pg_advisory_xact_lock_shared(?)", [
      PgSqlLock.AgentVaultAllowedApps(`project-${ORG_A}`)
    ]);
    expect(findByProjectId).toHaveBeenCalledWith(`project-${ORG_A}`, { tx });
  });

  test("a blocked app is refused with a 403 before the KMS work and the sign-in", async () => {
    const { service, kmsWrap, authorizeResourceConsent } = setup({
      allowedApps: { apps: { claude: false }, allowOtherApps: true }
    });
    const refusal = service.submitAuthorization(submit());
    await expect(refusal).rejects.toThrow(ForbiddenRequestError);
    await expect(refusal).rejects.toThrow("Project Payments doesn't allow Claude. Ask a project admin if you need it.");
    expect(kmsWrap).not.toHaveBeenCalled();
    expect(authorizeResourceConsent).not.toHaveBeenCalled();
  });

  test("an app blocked while the sign-in was in flight is refused under the lock", async () => {
    const { service, createWithId } = setup({ allowedAppsInTx: { apps: { claude: false }, allowOtherApps: true } });
    await expect(service.submitAuthorization(submit())).rejects.toThrow(ForbiddenRequestError);
    expect(createWithId).not.toHaveBeenCalled();
  });

  test("refuses when the MCP gateway was deleted or its URL moved before the transaction", async () => {
    const gone = setup();
    gone.findMcpGatewayForShare.mockResolvedValueOnce(undefined as never);
    await expect(gone.service.submitAuthorization(submit())).rejects.toThrow(BadRequestError);
    expect(gone.createWithId).not.toHaveBeenCalled();

    const moved = setup({ lockedProxy: proxyIn(ORG_A, { publicUrl: "https://other.example.com" }) });
    await expect(moved.service.submitAuthorization(submit())).rejects.toThrow(BadRequestError);
    expect(moved.createWithId).not.toHaveBeenCalled();
  });

  test("refuses when the URL now belongs to another project than the page showed", async () => {
    const { service, createWithId, authorizeResourceConsent } = setup();
    await expect(service.submitAuthorization(submit({ projectId: "project-shown" }))).rejects.toThrow(
      "This MCP gateway's URL changed while you were connecting."
    );
    expect(authorizeResourceConsent).not.toHaveBeenCalled();
    expect(createWithId).not.toHaveBeenCalled();
  });

  test("an org other than the session's is refused before any lookup", async () => {
    const { service, findMcpGatewaysByPublicUrlInOrgs } = setup();
    await expect(service.submitAuthorization(submit({ orgId: ORG_B }))).rejects.toThrow(BadRequestError);
    expect(findMcpGatewaysByPublicUrlInOrgs).not.toHaveBeenCalled();
  });

  test("a URL in another org is a 404 that names nothing", async () => {
    const { service } = setup({ proxies: [proxyIn(ORG_B)] });
    await expect(service.submitAuthorization(submit())).rejects.toThrow(NotFoundError);
  });

  test("a member without session access is refused", async () => {
    const { service, authorizeResourceConsent } = setup({ canUseSessions: false });
    await expect(service.submitAuthorization(submit())).rejects.toThrow(NotFoundError);
    expect(authorizeResourceConsent).not.toHaveBeenCalled();
  });
});

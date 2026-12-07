import { describe, expect, test, vi } from "vitest";

import { AuthMethod } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError } from "@app/lib/errors";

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
  mcpEndpointEnabled: true,
  mcpPublicUrl: PUBLIC_URL,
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
  services = [] as Record<string, unknown>[]
} = {}) => {
  const findByMcpPublicUrlInOrgs = vi.fn(async ({ orgIds }: { orgIds: string[] }) =>
    proxies.filter((proxy) => orgIds.includes(proxy.orgId))
  );
  const createWithId = vi.fn(async () => ({}));
  const findMcpSettingsForShare = vi.fn(async () => lockedProxy ?? proxies[0]);
  const authorizeResourceConsent = vi.fn(async (dto: { recordConsent: (args: unknown) => Promise<void> }) => {
    await dto.recordConsent({ tx: "tx", tokenSessionId: "ts-1", clientId: CLAUDE, clientName: "Claude" });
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
    oauthClientService: {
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
      findByMcpPublicUrlInOrgs,
      findMcpSettingsForShare,
      findMemberRootOrgs: async () => userOrgs
    } as never,
    agentVaultSessionDAL: { createWithId } as never,
    agentVaultResolveDAL: { findOwnerMcpServices: async () => services } as never,
    agentVaultPersonalValueDAL: { findForResolve: async () => [] } as never,
    accessBundlePermissionService: { getAccessBundlePermission } as never,
    kmsDataKeyService: { wrapKey: async () => Buffer.from("wrapped") } as never
  });
  return { service, findByMcpPublicUrlInOrgs, createWithId, authorizeResourceConsent, findMcpSettingsForShare };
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
  test("names the project, proxy and services in the session's own org", async () => {
    const { service } = setup();
    const result = await service.getAuthorizationRequest(request());
    expect(result.refusal).toBeNull();
    expect(result).toMatchObject({
      organization: { id: ORG_A, name: "Acme" },
      project: { name: "Payments" },
      proxy: { name: "prod-proxy", publicUrl: PUBLIC_URL },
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
        { id: "passthrough", mcpAvailability: "available" },
        { id: "legacy", mcpAvailability: "unsupportedTransport" }
      ]
    });
  });

  test("looks the URL up only in the user's orgs", async () => {
    const { service, findByMcpPublicUrlInOrgs } = setup({ proxies: [proxyIn(ORG_B)] });
    const result = await service.getAuthorizationRequest(request());
    expect(findByMcpPublicUrlInOrgs).toHaveBeenCalledWith(expect.objectContaining({ orgIds: [ORG_A] }));
    expect(result.refusal?.code).toBe(AgentVaultMcpAuthorizationRefusal.NotInOrg);
    expect(JSON.stringify(result)).not.toContain("Payments");
  });

  test("a registered app is looked up only in its own org", async () => {
    const { service, findByMcpPublicUrlInOrgs } = setup({
      userOrgs: [
        { id: ORG_A, name: "Acme" },
        { id: ORG_B, name: "Beta" }
      ],
      clientOrgId: ORG_B
    });
    const result = await service.getAuthorizationRequest(request());
    expect(findByMcpPublicUrlInOrgs).toHaveBeenCalledWith(expect.objectContaining({ orgIds: [ORG_B] }));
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
    expect(result).not.toHaveProperty("proxy");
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

  test("an endpoint that is off is refused", async () => {
    const { service } = setup({ proxies: [proxyIn(ORG_A, { mcpEndpointEnabled: false })] });
    const result = await service.getAuthorizationRequest(request());
    expect(result.refusal?.code).toBe(AgentVaultMcpAuthorizationRefusal.EndpointOff);
    expect(result).not.toHaveProperty("services");
  });

  test("two proxies at the URL in one org pick neither", async () => {
    const { service } = setup({ proxies: [proxyIn(ORG_A), proxyIn(ORG_A, { id: "proxy-2" })] });
    const result = await service.getAuthorizationRequest(request());
    expect(result.refusal?.code).toBe(AgentVaultMcpAuthorizationRefusal.NotInOrg);
  });

  test("a session in a sub-org of the proxy's org is asked to switch to the parent", async () => {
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

  test("inserts an MCP session in core's transaction, after locking the proxy row", async () => {
    const { service, createWithId, authorizeResourceConsent, findMcpSettingsForShare } = setup();
    const result = await service.submitAuthorization(submit());
    expect(result.callbackUrl).toContain("code=x");
    expect(authorizeResourceConsent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "agent-vault-mcp", resourceUrl: RESOURCE, orgId: ORG_A })
    );
    expect(findMcpSettingsForShare).toHaveBeenCalledWith(`proxy-${ORG_A}`, "tx");
    expect(createWithId).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "app",
        tokenHash: null,
        serviceScope: "all",
        oauthTokenSessionId: "ts-1",
        oauthClientId: CLAUDE,
        oauthClientName: "Claude",
        userId: "user-1",
        projectId: `project-${ORG_A}`
      }),
      "tx"
    );
  });

  test("refuses when the endpoint was turned off or the URL moved before the transaction", async () => {
    const off = setup({ lockedProxy: proxyIn(ORG_A, { mcpEndpointEnabled: false }) });
    await expect(off.service.submitAuthorization(submit())).rejects.toThrow(BadRequestError);
    expect(off.createWithId).not.toHaveBeenCalled();

    const moved = setup({ lockedProxy: proxyIn(ORG_A, { mcpPublicUrl: "https://other.example.com" }) });
    await expect(moved.service.submitAuthorization(submit())).rejects.toThrow(BadRequestError);
    expect(moved.createWithId).not.toHaveBeenCalled();
  });

  test("refuses when the URL now belongs to another project than the page showed", async () => {
    const { service, createWithId, authorizeResourceConsent } = setup();
    await expect(service.submitAuthorization(submit({ projectId: "project-shown" }))).rejects.toThrow(
      "This proxy's MCP URL changed while you were connecting."
    );
    expect(authorizeResourceConsent).not.toHaveBeenCalled();
    expect(createWithId).not.toHaveBeenCalled();
  });

  test("an org other than the session's is refused before any lookup", async () => {
    const { service, findByMcpPublicUrlInOrgs } = setup();
    await expect(service.submitAuthorization(submit({ orgId: ORG_B }))).rejects.toThrow(BadRequestError);
    expect(findByMcpPublicUrlInOrgs).not.toHaveBeenCalled();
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

import { describe, expect, test, vi } from "vitest";

import { PgSqlLock } from "@app/keystore/keystore";
import { BadRequestError, ConflictError, NotFoundError } from "@app/lib/errors";

import { AGENT_VAULT_MAX_PROXIES_PER_PROJECT } from "../agent-vault-proxy/agent-vault-proxy-fns";
import { AgentVaultProxyType } from "../agent-vault/agent-vault-enums";
import { agentVaultMcpGatewayServiceFactory } from "./agent-vault-mcp-gateway-service";

const config: { SITE_URL?: string } = { SITE_URL: "https://app.infisical.com" };
vi.mock("@app/lib/config/env", () => ({ getConfig: () => config }));
vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../resource-auth-method/resource-auth-method-fns", () => ({
  RESOURCE_TYPE_AGENT_VAULT_PROXY: "agent-vault-proxy",
  mintAgentVaultProxyJwt: ({ agentVaultProxyId, tokenVersion }: { agentVaultProxyId: string; tokenVersion: number }) =>
    `token:${agentVaultProxyId}:${tokenVersion}`
}));

const PROJECT_ID = "project-1";
const ORG_ID = "org-1";

const storedGateway = {
  id: "gateway-1",
  projectId: PROJECT_ID,
  type: AgentVaultProxyType.McpGateway,
  name: "apps",
  description: null,
  publicUrl: "https://mcp.example.com",
  trafficPolicy: "any-host",
  allowedHosts: null,
  pollInterval: 60,
  tokenVersion: 1,
  heartbeat: null,
  heartbeatTTL: null,
  createdAt: new Date(),
  updatedAt: new Date()
};

const setup = ({
  taken = [] as unknown[],
  rootOrgId = ORG_ID,
  current = storedGateway as Record<string, unknown>,
  isMissing = false,
  count = 0,
  canEdit = true
} = {}) => {
  const tx = { raw: vi.fn(async () => undefined) };
  const findMcpGatewaysByPublicUrlInOrgs = vi.fn(async () => taken);
  const updateById = vi.fn(async (_id: string, data: Record<string, unknown>) => ({ ...current, ...data }));
  const create = vi.fn(async (data: Record<string, unknown>) => ({ ...storedGateway, ...data, id: "gateway-2" }));
  const findByIdInProject = vi.fn(async () => (isMissing ? undefined : current));
  const countByProjectId = vi.fn(async () => count);
  const findForList = vi.fn(async () => ({ proxies: [storedGateway], totalCount: 1 }));
  const initAtCreate = vi.fn(async () => undefined);
  const deleteById = vi.fn(async () => current);
  const revokeAccess = vi.fn(async () => undefined);
  const service = agentVaultMcpGatewayServiceFactory({
    agentVaultProxyDAL: {
      transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
      findByIdInProject,
      findOne: async () => undefined,
      findByIdWithOrg: async (id: string) => ({ ...storedGateway, id, orgId: ORG_ID }),
      findMcpGatewaysByPublicUrlInOrgs,
      countByProjectId,
      findForList,
      create,
      updateById,
      deleteById
    } as never,
    projectPermissionService: {
      getProjectPermission: async () => ({ assert: () => undefined, can: () => canEdit }) as never
    },
    resourceAuthMethodService: { initAtCreate, revokeAccess } as never
  });
  const ctx = { principal: { type: "user", id: "user-1" }, org: { id: ORG_ID, rootOrgId } } as never;
  const update = (body: Record<string, unknown>) =>
    service.updateMcpGateway({ projectId: PROJECT_ID, ctx, mcpGatewayId: "gateway-1", ...body });
  const createGateway = (body: Record<string, unknown> = {}) =>
    service.createMcpGateway({
      projectId: PROJECT_ID,
      ctx,
      name: "apps",
      publicUrl: "https://mcp.example.com",
      ...body
    });
  return {
    service,
    ctx,
    update,
    createGateway,
    tx,
    create,
    findByIdInProject,
    countByProjectId,
    findForList,
    findMcpGatewaysByPublicUrlInOrgs,
    updateById,
    initAtCreate,
    deleteById,
    revokeAccess
  };
};

describe("creating an MCP gateway", () => {
  test("stores the canonical URL, no CA, type mcp-gateway, and issues a token", async () => {
    const { createGateway, create, tx, initAtCreate } = setup();
    const result = await createGateway({ publicUrl: "https://MCP.example.com/" });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        type: AgentVaultProxyType.McpGateway,
        publicUrl: "https://mcp.example.com",
        tokenVersion: 1
      }),
      tx
    );
    const [[stored]] = create.mock.calls as unknown as [[Record<string, unknown>]];
    expect(stored).not.toHaveProperty("rootCaCertificate");
    expect(stored).not.toHaveProperty("encryptedRootCaPrivateKey");
    expect(initAtCreate).toHaveBeenCalled();
    expect(tx.raw).toHaveBeenCalledWith("SELECT pg_advisory_xact_lock(?)", [
      PgSqlLock.AgentVaultProxyPublicUrl(ORG_ID)
    ]);
    expect(result.mcpGatewayToken).toBe("token:gateway-2:1");
    expect(result.mcpGateway.mcpUrl).toBe("https://mcp.example.com/mcp");
    expect(result.mcpGateway).not.toHaveProperty("trafficPolicy");
  });

  test("counts only MCP gateways against the cap", async () => {
    const { createGateway, countByProjectId } = setup({ count: AGENT_VAULT_MAX_PROXIES_PER_PROJECT });
    await expect(createGateway()).rejects.toThrow(`up to ${AGENT_VAULT_MAX_PROXIES_PER_PROJECT} MCP gateways`);
    expect(countByProjectId).toHaveBeenCalledWith(PROJECT_ID, AgentVaultProxyType.McpGateway, expect.anything());
  });

  test("a URL another MCP gateway in the org uses is a 409 naming its project", async () => {
    const { createGateway, create } = setup({ taken: [{ name: "staging", projectName: "Payments" }] });
    await expect(createGateway()).rejects.toThrow(
      "'https://mcp.example.com' is already used by an MCP gateway in project 'Payments'. Each MCP gateway needs its own public URL."
    );
    expect(create).not.toHaveBeenCalled();
  });

  test("refuses a sub-organization's project", async () => {
    const { createGateway } = setup({ rootOrgId: "root-org" });
    await expect(createGateway()).rejects.toThrow("sub-organization");
  });

  test("refuses without SITE_URL", async () => {
    config.SITE_URL = undefined;
    try {
      const { createGateway } = setup();
      await expect(createGateway()).rejects.toThrow("SITE_URL");
    } finally {
      config.SITE_URL = "https://app.infisical.com";
    }
  });

  test("refuses when Infisical's own address is plain HTTP, which the gateway won't send apps to", async () => {
    config.SITE_URL = "http://infisical.internal";
    try {
      const { createGateway } = setup();
      await expect(createGateway()).rejects.toThrow("reachable over HTTPS");
    } finally {
      config.SITE_URL = "https://app.infisical.com";
    }
  });

  test("refuses a URL with a path", async () => {
    const { createGateway, create } = setup();
    await expect(createGateway({ publicUrl: "https://mcp.example.com/mcp" })).rejects.toThrow(BadRequestError);
    expect(create).not.toHaveBeenCalled();
  });
});

describe("changing an MCP gateway's public URL", () => {
  test("stores the canonical URL after checking it is free in the org, under the org's lock", async () => {
    const { update, tx, findMcpGatewaysByPublicUrlInOrgs, updateById } = setup();
    const gateway = await update({ publicUrl: "https://NEW.example.com/" });
    expect(tx.raw).toHaveBeenCalledWith("SELECT pg_advisory_xact_lock(?)", [
      PgSqlLock.AgentVaultProxyPublicUrl(ORG_ID)
    ]);
    expect(findMcpGatewaysByPublicUrlInOrgs).toHaveBeenCalledWith(
      expect.objectContaining({ orgIds: [ORG_ID], publicUrl: "https://new.example.com", excludeId: "gateway-1" }),
      tx
    );
    expect(updateById).toHaveBeenCalledWith(
      "gateway-1",
      expect.objectContaining({ publicUrl: "https://new.example.com" }),
      tx
    );
    expect(gateway.mcpUrl).toBe("https://new.example.com/mcp");
  });

  test("a URL another MCP gateway in the org uses is a 409", async () => {
    const { update } = setup({ taken: [{ name: "staging", projectName: "Payments" }] });
    await expect(update({ publicUrl: "https://new.example.com" })).rejects.toThrow(ConflictError);
  });

  test("saving the same URL takes no uniqueness check", async () => {
    const { update, findMcpGatewaysByPublicUrlInOrgs } = setup();
    await update({ publicUrl: "https://mcp.example.com" });
    expect(findMcpGatewaysByPublicUrlInOrgs).not.toHaveBeenCalled();
  });

  test("a settings-only update takes no lock", async () => {
    const { update, tx, updateById } = setup();
    await update({ pollInterval: 30 });
    expect(tx.raw).not.toHaveBeenCalled();
    expect(updateById).toHaveBeenCalledWith("gateway-1", expect.objectContaining({ pollInterval: 30 }), undefined);
  });

  test("refuses a sub-organization's MCP gateway", async () => {
    const { update } = setup({ rootOrgId: "root-org" });
    await expect(update({ publicUrl: "https://new.example.com" })).rejects.toThrow("sub-organization");
  });
});

describe("the MCP gateway routes only reach MCP gateways", () => {
  test("a proxy's ID is a 404", async () => {
    const { update, findByIdInProject } = setup({ isMissing: true });
    await expect(update({ pollInterval: 30 })).rejects.toThrow(NotFoundError);
    expect(findByIdInProject).toHaveBeenCalledWith(
      expect.objectContaining({ id: "gateway-1", type: AgentVaultProxyType.McpGateway })
    );
  });

  test.each([
    { action: "delete", call: "deleteMcpGateway" },
    { action: "rotate", call: "rotateMcpGatewayToken" },
    { action: "revoke", call: "revokeMcpGatewayAccess" }
  ] as const)("$action looks the MCP gateway up with type mcp-gateway", async ({ call }) => {
    const { service, ctx, findByIdInProject } = setup();
    await service[call]({ projectId: PROJECT_ID, ctx, mcpGatewayId: "gateway-1" });
    expect(findByIdInProject).toHaveBeenCalledWith({
      id: "gateway-1",
      projectId: PROJECT_ID,
      type: AgentVaultProxyType.McpGateway
    });
  });

  test.each(["deleteMcpGateway", "rotateMcpGatewayToken", "revokeMcpGatewayAccess"] as const)(
    "%s on a proxy's ID is a 404 that changes nothing",
    async (call) => {
      const { service, ctx, updateById, deleteById, revokeAccess } = setup({ isMissing: true });
      await expect(service[call]({ projectId: PROJECT_ID, ctx, mcpGatewayId: "gateway-1" })).rejects.toThrow(
        NotFoundError
      );
      expect(updateById).not.toHaveBeenCalled();
      expect(deleteById).not.toHaveBeenCalled();
      expect(revokeAccess).not.toHaveBeenCalled();
    }
  );

  test("the list reads MCP gateways only, and a member sees only what connecting an app needs", async () => {
    const { service, ctx, findForList } = setup({ canEdit: false });
    const { mcpGateways } = await service.listMcpGateways({
      projectId: PROJECT_ID,
      ctx,
      orderBy: "createdAt",
      orderDirection: "desc",
      limit: 20,
      offset: 0
    });
    expect(findForList).toHaveBeenCalledWith(expect.objectContaining({ type: AgentVaultProxyType.McpGateway }));
    expect(mcpGateways).toEqual([
      { id: "gateway-1", name: "apps", mcpUrl: "https://mcp.example.com/mcp", heartbeat: null, isHealthy: false }
    ]);
  });
});

import { describe, expect, test, vi } from "vitest";

import { PgSqlLock } from "@app/keystore/keystore";
import { BadRequestError, ConflictError } from "@app/lib/errors";

import { agentVaultProxyServiceFactory } from "./agent-vault-proxy-service";

const config: { SITE_URL?: string } = { SITE_URL: "https://app.infisical.com" };
vi.mock("@app/lib/config/env", () => ({ getConfig: () => config }));
vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const PROJECT_ID = "project-1";
const ORG_ID = "org-1";

const storedProxy = {
  id: "proxy-1",
  projectId: PROJECT_ID,
  name: "prod",
  trafficPolicy: "any-host",
  allowedHosts: null,
  pollInterval: 60,
  mcpEndpointEnabled: false,
  mcpPublicUrl: null,
  createdAt: new Date()
};

const setup = ({
  taken = [] as unknown[],
  rootOrgId = ORG_ID,
  current = storedProxy as Record<string, unknown>
} = {}) => {
  const tx = { raw: vi.fn(async () => undefined) };
  const findByMcpPublicUrlInOrgs = vi.fn(async () => taken);
  const updateById = vi.fn(async (_id: string, data: Record<string, unknown>) => ({ ...current, ...data }));
  const service = agentVaultProxyServiceFactory({
    agentVaultProxyDAL: {
      transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
      findByIdInProject: async () => current,
      findOne: async () => undefined,
      findByMcpPublicUrlInOrgs,
      updateById
    } as never,
    projectPermissionService: {
      getProjectPermission: async () => ({ assert: () => undefined }) as never
    }
  } as never);
  const ctx = { principal: { type: "user", id: "user-1" }, org: { id: ORG_ID, rootOrgId } } as never;
  const update = (body: Record<string, unknown>) =>
    service.updateProxy({ projectId: PROJECT_ID, ctx, proxyId: "proxy-1", ...body });
  return { update, tx, findByMcpPublicUrlInOrgs, updateById };
};

describe("a proxy's MCP endpoint settings", () => {
  test("store the canonical URL after checking it is free in the org, under the org's lock", async () => {
    const { update, tx, findByMcpPublicUrlInOrgs, updateById } = setup();
    const proxy = await update({ mcpEndpointEnabled: true, mcpPublicUrl: "https://MCP.example.com/" });
    expect(tx.raw).toHaveBeenCalledWith("SELECT pg_advisory_xact_lock(?)", [
      PgSqlLock.AgentVaultProxyPublicUrl(ORG_ID)
    ]);
    expect(findByMcpPublicUrlInOrgs).toHaveBeenCalledWith(
      expect.objectContaining({ orgIds: [ORG_ID], mcpPublicUrl: "https://mcp.example.com", excludeProxyId: "proxy-1" }),
      tx
    );
    expect(updateById).toHaveBeenCalledWith(
      "proxy-1",
      expect.objectContaining({ mcpEndpointEnabled: true, mcpPublicUrl: "https://mcp.example.com" }),
      tx
    );
    expect(proxy.mcpEndpoint).toEqual({ url: "https://mcp.example.com/mcp" });
  });

  test("a URL another proxy in the org uses is a 409 naming its project but not the proxy", async () => {
    const { update } = setup({ taken: [{ name: "staging", projectName: "Payments", projectPendingDeletion: false }] });
    const result = update({ mcpPublicUrl: "https://mcp.example.com" });
    await expect(result).rejects.toThrow(ConflictError);
    await expect(result).rejects.toMatchObject({
      message:
        "'https://mcp.example.com' is already used by a proxy in project 'Payments'. Each proxy needs its own MCP public URL."
    });
  });

  test("a URL held by a project waiting to be deleted says how to free it", async () => {
    const { update } = setup({ taken: [{ name: "staging", projectName: "Payments", projectPendingDeletion: true }] });
    await expect(update({ mcpPublicUrl: "https://mcp.example.com" })).rejects.toThrow(
      "Restore or permanently delete project 'Payments' to free it."
    );
  });

  test("clearing the URL while the endpoint is on says to turn the endpoint off first", async () => {
    const { update } = setup({
      current: { ...storedProxy, mcpEndpointEnabled: true, mcpPublicUrl: "https://mcp.example.com" }
    });
    await expect(update({ mcpPublicUrl: null })).rejects.toThrow(
      "Turn off the proxy's MCP endpoint before clearing its public URL."
    );
  });

  test.each([
    ["a path", { mcpPublicUrl: "https://mcp.example.com/mcp" }],
    ["turning it on without a URL", { mcpEndpointEnabled: true }]
  ])("refuses %s", async (_, body) => {
    const { update, updateById } = setup();
    await expect(update(body)).rejects.toThrow(BadRequestError);
    expect(updateById).not.toHaveBeenCalled();
  });

  test("refuses a sub-organization's proxy", async () => {
    const { update } = setup({ rootOrgId: "root-org" });
    await expect(update({ mcpPublicUrl: "https://mcp.example.com" })).rejects.toThrow("sub-organization");
  });

  test("refuses turning it on without SITE_URL", async () => {
    config.SITE_URL = undefined;
    try {
      const { update } = setup();
      await expect(update({ mcpEndpointEnabled: true, mcpPublicUrl: "https://mcp.example.com" })).rejects.toThrow(
        "SITE_URL"
      );
    } finally {
      config.SITE_URL = "https://app.infisical.com";
    }
  });

  test("refuses turning it on when Infisical's own address is plain HTTP, which the proxy won't send apps to", async () => {
    config.SITE_URL = "http://infisical.internal";
    try {
      const { update } = setup();
      await expect(update({ mcpEndpointEnabled: true, mcpPublicUrl: "https://mcp.example.com" })).rejects.toThrow(
        "reachable over HTTPS"
      );
    } finally {
      config.SITE_URL = "https://app.infisical.com";
    }
  });

  test("clearing the URL takes no uniqueness check", async () => {
    const { update, findByMcpPublicUrlInOrgs } = setup({
      current: { ...storedProxy, mcpPublicUrl: "https://mcp.example.com" }
    });
    await update({ mcpPublicUrl: null });
    expect(findByMcpPublicUrlInOrgs).not.toHaveBeenCalled();
  });
});

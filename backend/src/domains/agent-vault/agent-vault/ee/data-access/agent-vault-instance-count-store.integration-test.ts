import { randomUUID } from "node:crypto";

import { ProjectType, TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { AgentVaultInstanceCountStore } from "./agent-vault-instance-count-store";

describe("AgentVaultInstanceCountStore", () => {
  // The counts are instance-wide, so exact deltas need a database no other file writes to.
  const h = setupIntegration({ freshDatabase: true });

  const getCounts = () => new AgentVaultInstanceCountStore(poolStoreConnection(h.db, () => h.db)).getInstanceCounts();

  const newProject = async () => {
    const org = await h.factories.organization();
    const { project } = await h.factories.project({ orgId: org.id, type: ProjectType.AgentVault, environments: [] });
    return project.id;
  };

  const proxy = (projectId: string, overrides: Record<string, unknown> = {}) =>
    h.db(TableName.AgentVaultProxy).insert({ projectId, name: `proxy-${randomUUID()}`, ...overrides });

  const mcpGateway = (projectId: string, overrides: Record<string, unknown> = {}) =>
    proxy(projectId, { type: "mcp-gateway", publicUrl: "https://mcp.integration.test", ...overrides });

  const managedMcpGateway = async (enabled: boolean) =>
    proxy(await newProject(), { type: "mcp-gateway", hosting: "managed", enabled });

  const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000);

  test("should count self-hosted proxies and gateways, active within three poll intervals, and enabled managed gateways", async () => {
    // Setup
    const before = await getCounts();
    const projectId = await newProject();
    await proxy(projectId, { heartbeat: new Date() });
    await proxy(projectId, { heartbeat: secondsAgo(600), pollInterval: 300 });
    await proxy(projectId, { heartbeat: secondsAgo(600), pollInterval: 60 });
    await proxy(projectId);
    await mcpGateway(projectId, { heartbeat: new Date() });
    await mcpGateway(projectId);
    await managedMcpGateway(true);
    await managedMcpGateway(false);

    // Action
    const after = await getCounts();

    // Assert
    expect({
      agentVaultProxies: after.agentVaultProxies - before.agentVaultProxies,
      activeAgentVaultProxies: after.activeAgentVaultProxies - before.activeAgentVaultProxies,
      agentVaultMcpGateways: after.agentVaultMcpGateways - before.agentVaultMcpGateways,
      activeAgentVaultMcpGateways: after.activeAgentVaultMcpGateways - before.activeAgentVaultMcpGateways,
      enabledManagedAgentVaultMcpGateways:
        after.enabledManagedAgentVaultMcpGateways - before.enabledManagedAgentVaultMcpGateways
    }).toEqual({
      agentVaultProxies: 4,
      activeAgentVaultProxies: 2,
      agentVaultMcpGateways: 2,
      activeAgentVaultMcpGateways: 1,
      enabledManagedAgentVaultMcpGateways: 1
    });
  });

  test("should count access bundles, and a project's services without the ones sent with a session", async () => {
    // Setup
    const before = await getCounts();
    const projectId = await newProject();
    await h.db(TableName.AgentVaultAccessBundle).insert({ projectId, name: "bundle" });
    await h.db(TableName.AgentVaultService).insert({
      projectId,
      name: "service",
      hostPattern: "api.integration.test",
      credentialType: "passthrough",
      credentialConfig: {}
    });
    const [session] = await h
      .db(TableName.AgentVaultSession)
      .insert({ projectId, actorName: "actor", tokenHash: randomUUID() })
      .returning("id");
    await h.db(TableName.AgentVaultService).insert({
      projectId,
      sessionId: session.id as string,
      position: 0,
      hostPattern: "inline.integration.test",
      credentialType: "passthrough",
      credentialConfig: {}
    });

    // Action
    const after = await getCounts();

    // Assert
    expect(after.agentVaultAccessBundles - before.agentVaultAccessBundles).toBe(1);
    expect(after.agentVaultServices - before.agentVaultServices).toBe(1);
  });
});

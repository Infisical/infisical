import { describe, expect, it } from "vitest";

import {
  AgentVaultSetupStep,
  doesAgentVaultSetupStepOpenCreate,
  getAgentVaultSetupStepLink
} from "./useAgentVaultSetupProgress";

const nothing = { hasProxy: false, hasMcpGateway: false, newestBundle: undefined };

describe("getAgentVaultSetupStepLink", () => {
  it("opens Proxies when nothing exists yet", () => {
    expect(
      getAgentVaultSetupStepLink(AgentVaultSetupStep.Proxy, "org", "project", nothing).to
    ).toBe("/organizations/$orgId/projects/agent-vault/$projectId/proxies");
  });

  it("opens MCP gateways when only a gateway exists", () => {
    expect(
      getAgentVaultSetupStepLink(AgentVaultSetupStep.Proxy, "org", "project", {
        ...nothing,
        hasMcpGateway: true
      }).to
    ).toBe("/organizations/$orgId/projects/agent-vault/$projectId/mcp-gateways");
  });

  it("opens Proxies when both exist", () => {
    expect(
      getAgentVaultSetupStepLink(AgentVaultSetupStep.Proxy, "org", "project", {
        ...nothing,
        hasProxy: true,
        hasMcpGateway: true
      }).to
    ).toBe("/organizations/$orgId/projects/agent-vault/$projectId/proxies");
  });
});

describe("doesAgentVaultSetupStepOpenCreate", () => {
  it("opens the create dialog only while neither a proxy nor a gateway exists", () => {
    expect(doesAgentVaultSetupStepOpenCreate(AgentVaultSetupStep.Proxy, nothing)).toBe(true);
    expect(
      doesAgentVaultSetupStepOpenCreate(AgentVaultSetupStep.Proxy, { ...nothing, hasProxy: true })
    ).toBe(false);
    expect(
      doesAgentVaultSetupStepOpenCreate(AgentVaultSetupStep.Proxy, {
        ...nothing,
        hasMcpGateway: true
      })
    ).toBe(false);
  });
});

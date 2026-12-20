import { describe, expect, it } from "vitest";

import { AgentVaultMcpGatewayHosting } from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultManagedMcpGateway,
  TAgentVaultSelfHostedMcpGateway
} from "@app/hooks/api/agentVault/types";

import {
  canMcpGatewayTakeSignIns,
  defaultMcpGatewayConnectOption,
  MANAGED_MCP_GATEWAY_DISABLE_TITLE,
  managedMcpGatewayState,
  managedMcpGatewayUnavailableReason,
  mcpGatewayConnectOptions,
  unavailableMcpGatewayOptionReason
} from "./agentVaultMcpGateways";

const managed = (
  change: Partial<TAgentVaultManagedMcpGateway> = {}
): TAgentVaultManagedMcpGateway => ({
  id: "managed",
  name: "Managed by Infisical",
  hosting: AgentVaultMcpGatewayHosting.Managed,
  mcpUrl: "https://app.infisical.com/api/agent-vault/mcp-gateways/managed/mcp",
  heartbeat: null,
  enabled: true,
  isAvailable: true,
  unavailableReason: null,
  isHealthy: true,
  ...change
});

const selfHosted = (
  change: Partial<TAgentVaultSelfHostedMcpGateway> = {}
): TAgentVaultSelfHostedMcpGateway => ({
  id: "self-hosted",
  name: "mcp-prod",
  hosting: AgentVaultMcpGatewayHosting.SelfHosted,
  mcpUrl: "https://mcp.acme.com/mcp",
  heartbeat: "2026-12-19T10:00:00.000Z",
  enabled: true,
  isAvailable: true,
  unavailableReason: null,
  isHealthy: true,
  ...change
});

describe("canMcpGatewayTakeSignIns", () => {
  it("counts the managed MCP gateway only while it's on and available", () => {
    expect(canMcpGatewayTakeSignIns(managed())).toBe(true);
    expect(canMcpGatewayTakeSignIns(managed({ enabled: false, isHealthy: false }))).toBe(false);
    expect(
      canMcpGatewayTakeSignIns(
        managed({ isAvailable: false, mcpUrl: null, unavailableReason: "Set SITE_URL" })
      )
    ).toBe(false);
  });

  it("counts a self-hosted MCP gateway once it has connected", () => {
    expect(canMcpGatewayTakeSignIns(selfHosted())).toBe(true);
    expect(canMcpGatewayTakeSignIns(selfHosted({ heartbeat: null }))).toBe(false);
  });
});

describe("mcpGatewayConnectOptions", () => {
  it("offers the managed MCP gateway first and opens on it while it's on", () => {
    const options = mcpGatewayConnectOptions([managed(), selfHosted()]);
    expect(options.map((option) => option.id)).toEqual(["managed", "self-hosted"]);
    expect(defaultMcpGatewayConnectOption(options)?.id).toBe("managed");
  });

  it("keeps a managed MCP gateway that's off, without its URL, and opens on one that works", () => {
    const options = mcpGatewayConnectOptions([managed({ enabled: false }), selfHosted()]);
    expect(options[0]).toEqual({
      id: "managed",
      name: "Managed by Infisical",
      url: null,
      blocked: { kind: "off" }
    });
    expect(defaultMcpGatewayConnectOption(options)?.id).toBe("self-hosted");
  });

  it("says why the managed MCP gateway is unavailable", () => {
    const options = mcpGatewayConnectOptions([
      managed({ isAvailable: false, mcpUrl: null, unavailableReason: "Set SITE_URL." })
    ]);
    expect(options[0].blocked).toEqual({ kind: "unavailable", reason: "Set SITE_URL." });
    expect(defaultMcpGatewayConnectOption(options)?.id).toBe("managed");
  });

  it("leaves out self-hosted MCP gateways that never connected", () => {
    expect(mcpGatewayConnectOptions([selfHosted({ heartbeat: null })])).toEqual([]);
  });
});

describe("managed MCP gateway status", () => {
  const unavailable = { isAvailable: false, mcpUrl: null, unavailableReason: "Set SITE_URL." };

  it("has no unavailable reason while the server gives none", () => {
    expect(managedMcpGatewayState(managed())).toBe("enabled");
    expect(managedMcpGatewayState(managed({ enabled: false }))).toBe("disabled");
    expect(managedMcpGatewayUnavailableReason(managed())).toBeNull();
  });

  it("says when an unavailable managed MCP gateway is also disabled", () => {
    expect(managedMcpGatewayState(managed({ ...unavailable, enabled: false }))).toBe("unavailable");
    expect(managedMcpGatewayUnavailableReason(managed(unavailable))).toBe("Set SITE_URL.");
    expect(managedMcpGatewayUnavailableReason(managed({ ...unavailable, enabled: false }))).toBe(
      "Set SITE_URL. It's also disabled."
    );
  });

  it("asks to disable it with the menu's verb", () => {
    expect(MANAGED_MCP_GATEWAY_DISABLE_TITLE).toBe("Disable the managed MCP gateway?");
  });
});

describe("unavailableMcpGatewayOptionReason", () => {
  it("gives the reason the managed MCP gateway can't be used, and nothing while it's only off", () => {
    expect(
      unavailableMcpGatewayOptionReason(
        mcpGatewayConnectOptions([
          managed({ isAvailable: false, mcpUrl: null, unavailableReason: "Set SITE_URL." })
        ])
      )
    ).toBe("Set SITE_URL.");
    expect(
      unavailableMcpGatewayOptionReason(mcpGatewayConnectOptions([managed({ enabled: false })]))
    ).toBeNull();
  });
});

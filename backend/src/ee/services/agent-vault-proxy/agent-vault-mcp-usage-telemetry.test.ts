import { describe, expect, test } from "vitest";

import { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import { AgentVaultProxyType, AgentVaultSessionSource } from "../agent-vault/agent-vault-enums";
import {
  mcpSessionActiveEvent,
  proxyUsageEvent,
  resolvedMcpSessionActiveEvent
} from "./agent-vault-mcp-usage-telemetry";

const SESSION_ID = "33333333-3333-4333-8333-333333333333";
const ORG_ID = "22222222-2222-4222-8222-222222222222";
const member = { id: "user-1", email: "ana@acme.com" };

describe("an app's session in use through an MCP gateway", () => {
  test("is sent once per session per UTC day, for the member, with fixed values only", () => {
    const event = mcpSessionActiveEvent({
      sessionId: SESSION_ID,
      orgId: ORG_ID,
      member,
      hosting: "managed",
      clientKey: "claude"
    });
    expect(event).toMatchObject({
      event: TelemetryEventType.AgentVaultMcpSessionActive,
      distinctId: "ana@acme.com",
      organizationId: ORG_ID,
      properties: { orgId: ORG_ID, hosting: "managed", clientKey: "claude" }
    });
    expect(event.dedup?.key).toBe(
      `telemetry-agent-vault-mcp-session-active:${SESSION_ID}:${new Date().toISOString().slice(0, 10)}`
    );
    expect(event.dedup?.ttlSeconds).toBeGreaterThan(24 * 60 * 60);
  });

  test("names an app Infisical doesn't recognise as other, and a member without an email by id", () => {
    const event = mcpSessionActiveEvent({
      sessionId: SESSION_ID,
      orgId: ORG_ID,
      member: { id: "user-1", email: null },
      hosting: "self-hosted",
      clientKey: null
    });
    expect(event.distinctId).toBe("user-user-1");
    expect(event.properties).toEqual({ orgId: ORG_ID, hosting: "self-hosted", clientKey: "other" });
  });

  test("counts only an app's session from a self-hosted gateway's resolve, never an agent's", () => {
    const resolved = (source: AgentVaultSessionSource) => ({
      sessionId: SESSION_ID,
      session: { source, client: { key: "codex" }, actor: { ...member, type: "user", name: "Ana" } }
    });
    expect(resolvedMcpSessionActiveEvent(resolved(AgentVaultSessionSource.App), ORG_ID)).toMatchObject({
      event: TelemetryEventType.AgentVaultMcpSessionActive,
      distinctId: "ana@acme.com",
      properties: { hosting: "self-hosted", clientKey: "codex" }
    });
    expect(resolvedMcpSessionActiveEvent(resolved(AgentVaultSessionSource.Token), ORG_ID)).toBeNull();
  });
});

describe("a proxy's usage report", () => {
  const report = { orgId: ORG_ID, reportId: "44444444-4444-4444-8444-444444444444" };
  const dedup = {
    key: "telemetry-agent-vault-proxy-usage-report:44444444-4444-4444-8444-444444444444",
    ttlSeconds: 600
  };

  test("from an MCP gateway is its tool calls, tied to the gateway", () => {
    expect(
      proxyUsageEvent({ ...report, proxyId: "gw-1", proxyType: AgentVaultProxyType.McpGateway, brokered: 12 })
    ).toEqual({
      event: TelemetryEventType.AgentVaultMcpToolCalled,
      distinctId: "agent-vault-proxy-gw-1",
      organizationId: ORG_ID,
      dedup,
      properties: { orgId: ORG_ID, hosting: "self-hosted", clientKey: "unknown", calls: 12 }
    });
  });

  test("from an HTTP proxy is its requests", () => {
    expect(
      proxyUsageEvent({ ...report, proxyId: "px-1", proxyType: AgentVaultProxyType.Proxy, brokered: 340 })
    ).toEqual({
      event: TelemetryEventType.AgentVaultProxyRequestsBrokered,
      distinctId: "agent-vault-proxy-px-1",
      organizationId: ORG_ID,
      dedup,
      properties: { orgId: ORG_ID, requests: 340 }
    });
  });

  test("that counted nothing sends nothing", () => {
    expect(
      proxyUsageEvent({ ...report, proxyId: "px-1", proxyType: AgentVaultProxyType.Proxy, brokered: 0 })
    ).toBeNull();
  });
});

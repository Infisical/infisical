import { TTelemetryEvent } from "@app/domains/platform/telemetry-core/ce/module";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";
import { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import { AgentVaultProxyType, AgentVaultSessionSource } from "../agent-vault/agent-vault-enums";

// Product analytics for apps using an MCP gateway. Only fixed values go out: how the gateway is hosted, the app
// Infisical recognises (never its client ID, a URL anyone can choose), and counts. Never a tool or service name, URL
// or anything a call carried.

export type TMcpGatewayHosting = "managed" | "self-hosted";

// The member an app signed in as, by email as the CLI identifies people, so a person's events join up across both.
export const mcpMemberDistinctId = (member: { id: string; email: string | null }) =>
  member.email || `user-${member.id}`;

export const mcpClientKey = (key: string | null | undefined) => key ?? "other";

// Checked every minute or so while an app is in use, so it is sent once per session per UTC day: enough to count
// active members, apps and days without a row per check.
export const mcpSessionActiveEvent = ({
  sessionId,
  orgId,
  member,
  hosting,
  clientKey
}: {
  sessionId: string;
  orgId: string;
  member: { id: string; email: string | null };
  hosting: TMcpGatewayHosting;
  clientKey: string | null | undefined;
}): TTelemetryEvent => ({
  event: TelemetryEventType.AgentVaultMcpSessionActive,
  distinctId: mcpMemberDistinctId(member),
  organizationId: orgId,
  dedup: {
    key: KeyStorePrefixes.TelemetryAgentVaultMcpSessionActive(sessionId, new Date().toISOString().slice(0, 10)),
    ttlSeconds: KeyStoreTtls.TelemetryAgentVaultMcpSessionActiveInSeconds
  },
  properties: { orgId, hosting, clientKey: mcpClientKey(clientKey) }
});

// A session a self-hosted MCP gateway resolved: only an app's session counts. A proxy resolves agents' sessions, which
// `cli-command:agent-vault run` already counts.
export const resolvedMcpSessionActiveEvent = (
  resolved: {
    sessionId: string;
    session: {
      source: AgentVaultSessionSource;
      client: { key: string | null } | null;
      actor: { id: string; email: string | null };
    };
  },
  orgId: string
): TTelemetryEvent | null =>
  resolved.session.source === AgentVaultSessionSource.App
    ? mcpSessionActiveEvent({
        sessionId: resolved.sessionId,
        orgId,
        member: resolved.session.actor,
        hosting: "self-hosted",
        clientKey: resolved.session.client?.key
      })
    : null;

// A proxy's usage report as product analytics: an MCP gateway's count is tool calls, a proxy's is HTTP requests. Tied
// to the reporter, since the report is one total for every session behind it.
export const proxyUsageEvent = ({
  proxyId,
  proxyType,
  orgId,
  reportId,
  brokered
}: {
  proxyId: string;
  proxyType: string;
  orgId: string;
  reportId: string;
  brokered: number;
}): TTelemetryEvent | null => {
  if (brokered <= 0) return null;
  // A proxy that missed the answer resends the report under the same reportId, which billing counts once
  // (claimReport); so does this, for the same window, also where billing is off.
  const reporter = {
    distinctId: `agent-vault-proxy-${proxyId}`,
    organizationId: orgId,
    dedup: {
      key: KeyStorePrefixes.TelemetryAgentVaultProxyUsageReport(reportId),
      ttlSeconds: KeyStoreTtls.TelemetryAgentVaultProxyUsageReportInSeconds
    }
  };
  return proxyType === AgentVaultProxyType.McpGateway
    ? {
        ...reporter,
        event: TelemetryEventType.AgentVaultMcpToolCalled,
        properties: { orgId, hosting: "self-hosted", clientKey: "unknown", calls: brokered }
      }
    : {
        ...reporter,
        event: TelemetryEventType.AgentVaultProxyRequestsBrokered,
        properties: { orgId, requests: brokered }
      };
};

import {
  AgentVaultMcpAvailability,
  AgentVaultMcpTransport,
  AgentVaultServiceType
} from "@app/hooks/api/agentVault/enums";
import { TAgentVaultService } from "@app/hooks/api/agentVault/types";

export const MCP_APP_UNAVAILABLE_LABEL = "Not Available to Apps";

export const MCP_APP_UNAVAILABLE_REASONS: Record<
  Exclude<AgentVaultMcpAvailability, AgentVaultMcpAvailability.Available>,
  string
> = {
  [AgentVaultMcpAvailability.UnsupportedTransport]:
    "This MCP server uses the legacy HTTP+SSE transport, which MCP gateways don't support."
};

// The same rule the approval page's list comes from: an MCP service, or a PostgreSQL or CockroachDB service, an app
// can't use through an MCP gateway. Null for one it can, and for every other type, which an MCP gateway doesn't serve
// at all.
export const mcpAppUnavailableReason = (service: TAgentVaultService) => {
  if (
    (service.type === AgentVaultServiceType.Postgres ||
      service.type === AgentVaultServiceType.Cockroachdb) &&
    service.availableThroughMcpGateways === false
  ) {
    return "Turned off for MCP gateways in this service's settings, so apps connected through an MCP gateway can't query it.";
  }
  if (service.type !== AgentVaultServiceType.Mcp) return null;
  if (service.transport === AgentVaultMcpTransport.Sse) {
    return `${MCP_APP_UNAVAILABLE_REASONS[AgentVaultMcpAvailability.UnsupportedTransport]} Apps connected through an MCP gateway can't use it yet.`;
  }
  return null;
};

import {
  AgentVaultCredentialType,
  AgentVaultMcpAvailability,
  AgentVaultMcpTransport,
  AgentVaultServiceType
} from "@app/hooks/api/agentVault/enums";
import { TAgentVaultService } from "@app/hooks/api/agentVault/types";

export const MCP_APP_UNAVAILABLE_REASONS: Record<
  Exclude<AgentVaultMcpAvailability, AgentVaultMcpAvailability.Available>,
  string
> = {
  [AgentVaultMcpAvailability.UnsupportedTransport]:
    "This MCP server uses the legacy HTTP+SSE transport, which the MCP endpoint doesn't support.",
  [AgentVaultMcpAvailability.Passthrough]:
    "This service sends the caller's own credential, which the MCP endpoint never forwards."
};

// The same rule the approval page's list comes from: an MCP service an AI app can't use through a proxy's MCP
// endpoint. Null for one it can, and for every other type, which the endpoint doesn't serve at all.
export const mcpAppUnavailableReason = (service: TAgentVaultService) => {
  if (service.type !== AgentVaultServiceType.Mcp) return null;
  if (service.transport === AgentVaultMcpTransport.Sse) {
    return MCP_APP_UNAVAILABLE_REASONS[AgentVaultMcpAvailability.UnsupportedTransport];
  }
  if (
    (service.credential.type as AgentVaultCredentialType) === AgentVaultCredentialType.Passthrough
  ) {
    return MCP_APP_UNAVAILABLE_REASONS[AgentVaultMcpAvailability.Passthrough];
  }
  return null;
};

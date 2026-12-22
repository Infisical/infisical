import { AgentVaultMcpGatewayHosting } from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultManagedMcpGateway,
  TAgentVaultMcpGateway
} from "@app/hooks/api/agentVault/types";

export const isManagedMcpGateway = (
  mcpGateway: TAgentVaultMcpGateway
): mcpGateway is TAgentVaultManagedMcpGateway =>
  mcpGateway.hosting === AgentVaultMcpGatewayHosting.Managed;

// A self-hosted MCP gateway that has never connected can't answer yet; the managed one answers while it's on.
export const canMcpGatewayTakeSignIns = (mcpGateway: TAgentVaultMcpGateway) =>
  isManagedMcpGateway(mcpGateway)
    ? mcpGateway.enabled && mcpGateway.unavailableReason === null
    : Boolean(mcpGateway.heartbeat);

export type TManagedMcpGatewayState = "enabled" | "disabled" | "unavailable";

export const managedMcpGatewayState = (
  mcpGateway: TAgentVaultManagedMcpGateway
): TManagedMcpGatewayState => {
  if (mcpGateway.unavailableReason !== null) return "unavailable";
  return mcpGateway.enabled ? "enabled" : "disabled";
};

// Unavailable wins over Disabled in the status, so the reason also says when the admin's switch is off.
export const managedMcpGatewayUnavailableReason = (mcpGateway: TAgentVaultManagedMcpGateway) => {
  if (mcpGateway.unavailableReason === null) return null;
  return mcpGateway.enabled
    ? mcpGateway.unavailableReason
    : `${mcpGateway.unavailableReason} It's also disabled.`;
};

export type TMcpGatewayConnectOption = {
  id: string;
  name: string;
  /** Null while apps can't sign in through it; blocked says why. */
  url: string | null;
  blocked: null | { kind: "off" } | { kind: "unavailable"; reason: string };
};

// Connect an App offers the managed MCP gateway in any state, so a member learns why it can't be used yet, and the
// self-hosted ones that have connected. The server lists the managed one first.
export const mcpGatewayConnectOptions = (
  mcpGateways: TAgentVaultMcpGateway[]
): TMcpGatewayConnectOption[] =>
  mcpGateways.flatMap((mcpGateway): TMcpGatewayConnectOption[] => {
    const { id, name } = mcpGateway;
    if (!isManagedMcpGateway(mcpGateway))
      return mcpGateway.heartbeat ? [{ id, name, url: mcpGateway.mcpUrl, blocked: null }] : [];
    if (mcpGateway.unavailableReason !== null)
      return [
        {
          id,
          name,
          url: null,
          blocked: { kind: "unavailable", reason: mcpGateway.unavailableReason }
        }
      ];
    if (!mcpGateway.enabled) return [{ id, name, url: null, blocked: { kind: "off" } }];
    return [{ id, name, url: mcpGateway.mcpUrl, blocked: null }];
  });

// The option Connect an App opens on: the first one apps can use, else the first one, which says why it can't.
export const defaultMcpGatewayConnectOption = (options: TMcpGatewayConnectOption[]) =>
  options.find((option) => option.url) ?? options[0];

// Why the managed MCP gateway can't be used on this instance, for a member with no other MCP gateway to connect to.
export const unavailableMcpGatewayOptionReason = (options: TMcpGatewayConnectOption[]) => {
  const blocked = options.find((option) => option.blocked?.kind === "unavailable")?.blocked;
  return blocked?.kind === "unavailable" ? blocked.reason : null;
};

export const MCP_GATEWAY_OFF_MEMBER_TEXT = "Ask a project admin to turn on the MCP gateway.";

export const MANAGED_MCP_GATEWAY_DISABLE_TITLE = "Disable the managed MCP gateway?";
export const MANAGED_MCP_GATEWAY_DISABLE_TEXT =
  "Apps stay connected but can't use it until you turn it back on. To remove an app's access for good, disconnect it in Connected apps.";

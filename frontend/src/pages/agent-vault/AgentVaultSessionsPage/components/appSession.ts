import { mcpAppLabel } from "@app/components/agent-vault/McpApp";
import { memberDisplayName } from "@app/components/agent-vault/MemberName";
import { AgentVaultSessionSource } from "@app/hooks/api/agentVault/enums";
import { TAgentVaultSession } from "@app/hooks/api/agentVault/types";

export const SESSION_SOURCE_LABELS: Record<AgentVaultSessionSource, string> = {
  [AgentVaultSessionSource.OAuth]: "App sign-in",
  [AgentVaultSessionSource.Token]: "Session token"
};

// Signed in from an app through a proxy's MCP endpoint rather than created with a session token.
export const appOf = (session: Pick<TAgentVaultSession, "source" | "client">) =>
  session.source === AgentVaultSessionSource.OAuth ? session.client : null;

// The sign-in slides with use, so there is no date to show; it lasts the org's session length, or the instance default.
export const appSessionNeverHint = (session: Pick<TAgentVaultSession, "source" | "client">) => {
  const app = appOf(session);
  return app
    ? `Runs until revoked, or until ${mcpAppLabel(app)} goes unused for longer than your organization's session length.`
    : undefined;
};

export const APP_SESSION_ACCESS = "All MCP services";

// An app session reaches every MCP service its user reaches, read live, rather than a bundle or a list.
export const appSessionAccessHint = (session: Pick<TAgentVaultSession, "actor">) =>
  `Every MCP service ${memberDisplayName(session.actor)} can use, including ones added later.`;

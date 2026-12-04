import { memberDisplayName } from "@app/components/agent-vault/MemberName";
import { AgentVaultSessionSource } from "@app/hooks/api/agentVault/enums";
import { TAgentVaultSession } from "@app/hooks/api/agentVault/types";

export const SESSION_SOURCE_LABELS: Record<AgentVaultSessionSource, string> = {
  [AgentVaultSessionSource.OAuth]: "AI App",
  [AgentVaultSessionSource.Token]: "Session token"
};

// Signed in from an AI app through a proxy's MCP endpoint rather than created with a session token.
export const aiAppOf = (session: Pick<TAgentVaultSession, "source" | "client">) =>
  session.source === AgentVaultSessionSource.OAuth ? session.client : null;

export const AI_APP_SESSION_EXPIRY = "Until disconnected or unused for 90 days";

// An AI app session reaches every MCP service its user reaches, read live, rather than a bundle or a list.
export const aiAppSessionAccess = (session: Pick<TAgentVaultSession, "actor">) =>
  `All of ${memberDisplayName(session.actor)}'s MCP services`;

import { ResourceType } from "@app/db/schemas";

export type TAgentVaultGrantResourceType =
  | ResourceType.AgentVaultAccessBundle
  | ResourceType.AgentVaultService
  | ResourceType.AgentVaultSkill;

// What an Agent Vault grant can be on. Grants are written, reaped and counted for reach from this one list, so a type
// added here is all three.
export const AGENT_VAULT_GRANT_RESOURCE_TYPES: TAgentVaultGrantResourceType[] = [
  ResourceType.AgentVaultAccessBundle,
  ResourceType.AgentVaultService,
  ResourceType.AgentVaultSkill
];

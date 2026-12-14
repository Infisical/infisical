// The strings are frozen: audit logs and telemetry record them.
export enum ResourceType {
  Gateway = "gateway",
  Relay = "relay",
  Kmip = "kmip",
  AgentVaultProxy = "agentVaultProxy"
}

export type TResourceRef = { type: ResourceType; id: string };

export const RESOURCE_LABEL: Record<ResourceType, string> = {
  [ResourceType.Gateway]: "Gateway",
  [ResourceType.Relay]: "Relay",
  [ResourceType.Kmip]: "KMIP server",
  [ResourceType.AgentVaultProxy]: "Agent Vault proxy"
};

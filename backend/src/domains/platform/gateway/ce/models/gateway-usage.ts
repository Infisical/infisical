// The keys of the "connected resources" responses. Each is filled by the usage provider of that kind.
export enum GatewayUsageKind {
  AppConnections = "appConnections",
  DynamicSecrets = "dynamicSecrets",
  KubernetesAuths = "kubernetesAuths",
  PkiDiscoveryConfigs = "pkiDiscoveryConfigs",
  PamAccounts = "pamAccounts",
  PamAccountTemplates = "pamAccountTemplates"
}

// Kinds that can bind to a pool; the pool "connected resources" response has exactly these keys.
export const POOL_USAGE_KINDS = [
  GatewayUsageKind.KubernetesAuths,
  GatewayUsageKind.PkiDiscoveryConfigs,
  GatewayUsageKind.AppConnections,
  GatewayUsageKind.DynamicSecrets
] as const;

export type TPoolUsageKind = (typeof POOL_USAGE_KINDS)[number];

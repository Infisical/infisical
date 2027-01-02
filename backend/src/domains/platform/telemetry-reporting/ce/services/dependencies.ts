import type { TReadOptions } from "@app/domains/lib/data-access";

import type { TGatewayUsageCounts } from "../models/gateway-org-usage";
import type { TPamUsageCounts } from "../models/pam-org-usage";

type TInstanceCountService<TCounts> = {
  getInstanceCounts(options?: TReadOptions): Promise<TCounts>;
};

// EE editions, which this CE domain can't import.
export type TUserFederationInstanceCountService = TInstanceCountService<{
  samlConfigs: number;
  oidcConfigs: number;
  ldapConfigs: number;
  scimTokens: number;
}>;

export type TAuditLogStorageInstanceCountService = TInstanceCountService<{ auditLogStreams: number }>;

export type TGatewayInstanceCountService = TInstanceCountService<{ activeGateways: number }>;

export type TPamInstanceCountService = TInstanceCountService<{
  pamResources: number;
  pamAccounts: number;
  pamAccountTypeBreakdown: Record<string, number>;
}>;

export type TAgentVaultInstanceCountService = TInstanceCountService<{
  agentVaultProxies: number;
  activeAgentVaultProxies: number;
  agentVaultMcpGateways: number;
  activeAgentVaultMcpGateways: number;
  enabledManagedAgentVaultMcpGateways: number;
  agentVaultAccessBundles: number;
  agentVaultServices: number;
}>;

export type TPamOrgUsageService = {
  getUsageByRootOrg(): Promise<(TPamUsageCounts & { rootOrgId: string })[]>;
  getEmptyUsage(): TPamUsageCounts;
};

export type TGatewayOrgUsageReader = {
  getUsageByRootOrg(): Promise<(TGatewayUsageCounts & { rootOrgId: string })[]>;
};

export type TReportedUsage = "pam" | "gateway";

// The orgs whose usage PostHog holds. Never expires, like the group properties it tracks.
export type TReportedOrgsCache = {
  // From the primary, so a lagging replica can't hide an org.
  list(usage: TReportedUsage): Promise<string[]>;
  save(usage: TReportedUsage, orgIds: string[]): Promise<void>;
};

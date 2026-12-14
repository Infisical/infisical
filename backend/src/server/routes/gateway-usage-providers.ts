import { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import { GatewayUsageKind, TGatewayUsageProvider } from "@app/domains/platform/gateway/ce/module";
import { TDynamicSecretDALFactory } from "@app/ee/services/dynamic-secret/dynamic-secret-dal";
import { TPamAccountTemplateDALFactory } from "@app/ee/services/pam-account-template/pam-account-template-dal";
import { TPamAccountDALFactory } from "@app/ee/services/pam-account/pam-account-dal";
import { TPkiDiscoveryConfigDALFactory } from "@app/ee/services/pki-discovery/pki-discovery-config-dal";
import { TIdentityKubernetesAuthDALFactory } from "@app/services/identity-kubernetes-auth/identity-kubernetes-auth-dal";

type TPerIdCount = (id: string) => Promise<number>;
type TGroupedCount = (ids: string[]) => Promise<{ id: string; count: number }[]>;

const countEach =
  (count: TPerIdCount) =>
  async (ids: string[]): Promise<Map<string, number>> =>
    new Map(await Promise.all(ids.map(async (id) => [id, await count(id)] as const)));

const countGrouped =
  (count: TGroupedCount) =>
  async (ids: string[]): Promise<Map<string, number>> => {
    if (!ids.length) return new Map();
    return new Map((await count(ids)).map(({ id, count: total }) => [id, total]));
  };

type TGatewayUsageProviderDeps = {
  connectionAccessService: Pick<TConnectionAccessService, "listByGateway" | "countByGateway">;
  dynamicSecretDAL: Pick<
    TDynamicSecretDALFactory,
    "findByGatewayId" | "countByGatewayId" | "findByGatewayPoolId" | "countByGatewayPoolId"
  >;
  identityKubernetesAuthDAL: Pick<
    TIdentityKubernetesAuthDALFactory,
    "findByGatewayId" | "countByGatewayId" | "findByGatewayPoolId" | "countByGatewayPoolId"
  >;
  pkiDiscoveryConfigDAL: Pick<
    TPkiDiscoveryConfigDALFactory,
    "findByGatewayId" | "countByGatewayId" | "findByGatewayPoolId" | "countByGatewayPoolId"
  >;
  pamAccountDAL: Pick<TPamAccountDALFactory, "findByGatewayId" | "countByGatewayIds">;
  pamAccountTemplateDAL: Pick<TPamAccountTemplateDALFactory, "findByGatewayId" | "countByGatewayIds">;
};

// The gateway delete guard and "connected resources" views read these tables through the Gateway usage registry.
// Counts run per id where the legacy DALs count one gateway at a time, as the legacy list did.
export const buildGatewayUsageProviders = ({
  connectionAccessService,
  dynamicSecretDAL,
  identityKubernetesAuthDAL,
  pkiDiscoveryConfigDAL,
  pamAccountDAL,
  pamAccountTemplateDAL
}: TGatewayUsageProviderDeps): TGatewayUsageProvider[] => {
  const appConnections: TGatewayUsageProvider<GatewayUsageKind.AppConnections> = {
    kind: GatewayUsageKind.AppConnections,
    findByGateway: (gatewayId) => connectionAccessService.listByGateway({ gatewayId }),
    countByGateways: countEach((gatewayId) => connectionAccessService.countByGateway({ gatewayId })),
    findByPool: (gatewayPoolId) => connectionAccessService.listByGateway({ gatewayPoolId }),
    countByPools: countEach((gatewayPoolId) => connectionAccessService.countByGateway({ gatewayPoolId }))
  };
  const dynamicSecrets: TGatewayUsageProvider<GatewayUsageKind.DynamicSecrets> = {
    kind: GatewayUsageKind.DynamicSecrets,
    findByGateway: (gatewayId) => dynamicSecretDAL.findByGatewayId(gatewayId),
    countByGateways: countEach((id) => dynamicSecretDAL.countByGatewayId(id)),
    findByPool: (poolId) => dynamicSecretDAL.findByGatewayPoolId(poolId),
    countByPools: countEach((id) => dynamicSecretDAL.countByGatewayPoolId(id))
  };
  const kubernetesAuths: TGatewayUsageProvider<GatewayUsageKind.KubernetesAuths> = {
    kind: GatewayUsageKind.KubernetesAuths,
    findByGateway: (gatewayId) => identityKubernetesAuthDAL.findByGatewayId(gatewayId),
    countByGateways: countEach((id) => identityKubernetesAuthDAL.countByGatewayId(id)),
    findByPool: (poolId) => identityKubernetesAuthDAL.findByGatewayPoolId(poolId),
    countByPools: countEach((id) => identityKubernetesAuthDAL.countByGatewayPoolId(id))
  };
  const pkiDiscoveryConfigs: TGatewayUsageProvider<GatewayUsageKind.PkiDiscoveryConfigs> = {
    kind: GatewayUsageKind.PkiDiscoveryConfigs,
    findByGateway: (gatewayId) => pkiDiscoveryConfigDAL.findByGatewayId(gatewayId),
    countByGateways: countEach((id) => pkiDiscoveryConfigDAL.countByGatewayId(id)),
    findByPool: (poolId) => pkiDiscoveryConfigDAL.findByGatewayPoolId(poolId),
    countByPools: countEach((id) => pkiDiscoveryConfigDAL.countByGatewayPoolId(id))
  };
  const pamAccounts: TGatewayUsageProvider<GatewayUsageKind.PamAccounts> = {
    kind: GatewayUsageKind.PamAccounts,
    findByGateway: (gatewayId) => pamAccountDAL.findByGatewayId(gatewayId),
    countByGateways: countGrouped((ids) => pamAccountDAL.countByGatewayIds(ids))
  };
  const pamAccountTemplates: TGatewayUsageProvider<GatewayUsageKind.PamAccountTemplates> = {
    kind: GatewayUsageKind.PamAccountTemplates,
    findByGateway: async (gatewayId) => pamAccountTemplateDAL.findByGatewayId(gatewayId),
    countByGateways: countGrouped((ids) => pamAccountTemplateDAL.countByGatewayIds(ids))
  };

  return [appConnections, dynamicSecrets, kubernetesAuths, pkiDiscoveryConfigs, pamAccounts, pamAccountTemplates];
};

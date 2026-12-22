import { GatewayUsageKind, TGatewayUsageProvider } from "@app/domains/platform/gateway/ce/module";

import { TKubernetesGatewayUsageStore } from "../dependencies";

// Lists the Kubernetes Auth configs that send through a gateway or pool, so Gateway's delete guard and "connected
// resources" views can show them.
export class KubernetesAuthGatewayUsageProvider implements TGatewayUsageProvider<GatewayUsageKind.KubernetesAuths> {
  readonly kind = GatewayUsageKind.KubernetesAuths as const;

  constructor(private readonly usageStore: TKubernetesGatewayUsageStore) {}

  findByGateway(gatewayId: string) {
    return this.usageStore.findByGatewayId(gatewayId);
  }

  countByGateways(gatewayIds: string[]) {
    return this.usageStore.countByGatewayIds(gatewayIds);
  }

  findByPool(poolId: string) {
    return this.usageStore.findByGatewayPoolId(poolId);
  }

  countByPools(poolIds: string[]) {
    return this.usageStore.countByGatewayPoolIds(poolIds);
  }
}

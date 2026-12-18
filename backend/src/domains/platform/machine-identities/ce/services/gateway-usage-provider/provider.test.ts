import { GatewayUsageKind } from "@app/domains/platform/gateway/ce/module";

import { TKubernetesGatewayUsageStore } from "../dependencies";
import { KubernetesAuthGatewayUsageProvider } from "./provider";

const THROUGH_GATEWAY = { id: "k8s-1", identityId: "identity-1", identityName: "through-gateway" };
const THROUGH_POOL = { id: "k8s-2", identityId: "identity-2", identityName: "through-pool" };

const usageStore: TKubernetesGatewayUsageStore = {
  findByGatewayId: async (gatewayId) => (gatewayId === "gateway-1" ? [THROUGH_GATEWAY] : []),
  countByGatewayIds: async (gatewayIds) => new Map(gatewayIds.map((id) => [id, id === "gateway-1" ? 1 : 0])),
  findByGatewayPoolId: async (poolId) => (poolId === "pool-1" ? [THROUGH_POOL] : []),
  countByGatewayPoolIds: async (poolIds) => new Map(poolIds.map((id) => [id, id === "pool-1" ? 1 : 0]))
};

describe("KubernetesAuthGatewayUsageProvider.findByGateway", () => {
  test("should list the Kubernetes Auth configs that send through the gateway, under the Kubernetes Auth kind", async () => {
    // Setup
    const provider = new KubernetesAuthGatewayUsageProvider(usageStore);

    // Action
    const found = await provider.findByGateway("gateway-1");

    // Assert
    expect(provider.kind).toBe(GatewayUsageKind.KubernetesAuths);
    expect(found).toEqual([THROUGH_GATEWAY]);
  });
});

describe("KubernetesAuthGatewayUsageProvider.countByGateways", () => {
  test("should count per gateway, with a zero for an unused one", async () => {
    // Setup
    const provider = new KubernetesAuthGatewayUsageProvider(usageStore);

    // Action
    const counts = await provider.countByGateways(["gateway-1", "gateway-2"]);

    // Assert
    expect(counts).toEqual(
      new Map([
        ["gateway-1", 1],
        ["gateway-2", 0]
      ])
    );
  });
});

describe("KubernetesAuthGatewayUsageProvider.findByPool", () => {
  test("should list the Kubernetes Auth configs that send through the pool", async () => {
    // Setup
    const provider = new KubernetesAuthGatewayUsageProvider(usageStore);

    // Action
    const found = await provider.findByPool("pool-1");

    // Assert
    expect(found).toEqual([THROUGH_POOL]);
  });
});

describe("KubernetesAuthGatewayUsageProvider.countByPools", () => {
  test("should count per pool", async () => {
    // Setup
    const provider = new KubernetesAuthGatewayUsageProvider(usageStore);

    // Action
    const counts = await provider.countByPools(["pool-1", "pool-2"]);

    // Assert
    expect(counts).toEqual(
      new Map([
        ["pool-1", 1],
        ["pool-2", 0]
      ])
    );
  });
});

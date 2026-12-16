import { GatewayUsageKind, POOL_USAGE_KINDS, TGatewayUsageProvider } from "../../../ce/services/dependencies";
import { GatewayUsageRegistry } from "./gateway-usage-registry";

const POOL_KINDS = new Set<GatewayUsageKind>(POOL_USAGE_KINDS);

type TProviderData = {
  byGateway?: Record<string, unknown[]>;
  byPool?: Record<string, unknown[]>;
};

// A provider that counts its own items, recording each batched count call.
const provider = (kind: GatewayUsageKind, data: TProviderData = {}, withPoolMethods = POOL_KINDS.has(kind)) => {
  const countCalls: { method: "countByGateways" | "countByPools"; ids: string[] }[] = [];
  const countOf = (items: Record<string, unknown[]> | undefined, ids: string[]) =>
    new Map(ids.filter((id) => items?.[id]?.length).map((id) => [id, items?.[id]?.length ?? 0]));
  const built = {
    kind,
    findByGateway: async (gatewayId: string) => data.byGateway?.[gatewayId] ?? [],
    countByGateways: async (ids: string[]) => {
      countCalls.push({ method: "countByGateways", ids });
      return countOf(data.byGateway, ids);
    },
    ...(withPoolMethods && {
      findByPool: async (poolId: string) => data.byPool?.[poolId] ?? [],
      countByPools: async (ids: string[]) => {
        countCalls.push({ method: "countByPools", ids });
        return countOf(data.byPool, ids);
      }
    })
  } as unknown as TGatewayUsageProvider;
  return { provider: built, countCalls };
};

const registerAll = (registry: GatewayUsageRegistry, data: Partial<Record<GatewayUsageKind, TProviderData>> = {}) =>
  Object.values(GatewayUsageKind).map((kind) => {
    const built = provider(kind, data[kind]);
    registry.registerUsageProvider(built.provider);
    return built;
  });

describe("GatewayUsageRegistry.registerUsageProvider", () => {
  test("should refuse a second provider of the same kind", () => {
    // Setup
    const registry = new GatewayUsageRegistry();
    registry.registerUsageProvider(provider(GatewayUsageKind.AppConnections).provider);

    // Action
    const register = () => registry.registerUsageProvider(provider(GatewayUsageKind.AppConnections).provider);

    // Assert
    expect(register).toThrow('Gateway usage provider "appConnections" is already registered');
  });

  test("should refuse a provider registered after seal", () => {
    // Setup
    const registry = new GatewayUsageRegistry();
    registerAll(registry);
    registry.seal();

    // Action
    const register = () => registry.registerUsageProvider(provider(GatewayUsageKind.PamAccounts).provider);

    // Assert
    expect(register).toThrow("registered after the registry was sealed");
  });
});

describe("GatewayUsageRegistry.seal", () => {
  test("should list every kind without a provider", () => {
    // Setup
    const registry = new GatewayUsageRegistry();
    registry.registerUsageProvider(provider(GatewayUsageKind.AppConnections).provider);
    registry.registerUsageProvider(provider(GatewayUsageKind.DynamicSecrets).provider);
    registry.registerUsageProvider(provider(GatewayUsageKind.KubernetesAuths).provider);
    registry.registerUsageProvider(provider(GatewayUsageKind.PkiDiscoveryConfigs).provider);

    // Action
    const seal = () => registry.seal();

    // Assert
    expect(seal).toThrow("Gateway usage providers are missing for: pamAccounts, pamAccountTemplates, iacProjects");
  });

  test("should refuse a pool kind without the pool methods", () => {
    // Setup
    const registry = new GatewayUsageRegistry();
    for (const kind of Object.values(GatewayUsageKind)) {
      const withPoolMethods = POOL_KINDS.has(kind) && kind !== GatewayUsageKind.DynamicSecrets;
      registry.registerUsageProvider(provider(kind, {}, withPoolMethods).provider);
    }

    // Action
    const seal = () => registry.seal();

    // Assert
    expect(seal).toThrow("must implement findByPool and countByPools for: dynamicSecrets");
  });

  test("should refuse pool methods on a kind that cannot bind to a pool", () => {
    // Setup
    const registry = new GatewayUsageRegistry();
    for (const kind of Object.values(GatewayUsageKind)) {
      registry.registerUsageProvider(
        provider(kind, {}, POOL_KINDS.has(kind) || kind === GatewayUsageKind.PamAccounts).provider
      );
    }

    // Action
    const seal = () => registry.seal();

    // Assert
    expect(seal).toThrow("must not implement pool methods: pamAccounts");
  });

  test("should seal when every kind is registered", () => {
    // Setup
    const registry = new GatewayUsageRegistry();
    registerAll(registry);

    // Action
    const seal = () => registry.seal();

    // Assert
    expect(seal).not.toThrow();
  });
});

describe("GatewayUsageRegistry reads", () => {
  test("should return every kind for a gateway, empty where nothing uses it", async () => {
    // Setup
    const registry = new GatewayUsageRegistry();
    registerAll(registry, {
      [GatewayUsageKind.AppConnections]: { byGateway: { "gw-1": [{ id: "conn-1" }] } },
      [GatewayUsageKind.PamAccounts]: { byGateway: { "gw-1": [{ id: "pam-1" }, { id: "pam-2" }] } }
    });

    // Action
    const resources = await registry.listForGateway("gw-1");

    // Assert
    expect(resources).toEqual({
      appConnections: [{ id: "conn-1" }],
      dynamicSecrets: [],
      kubernetesAuths: [],
      pkiDiscoveryConfigs: [],
      pamAccounts: [{ id: "pam-1" }, { id: "pam-2" }],
      pamAccountTemplates: [],
      iacProjects: []
    });
  });

  test("should read only the asked kind's provider for one gateway", async () => {
    // Setup
    const registry = new GatewayUsageRegistry();
    const providers = registerAll(registry, {
      [GatewayUsageKind.AppConnections]: { byGateway: { "gw-1": [{ id: "conn-1" }] } }
    });
    for (const { provider: other } of providers) {
      if (other.kind !== GatewayUsageKind.AppConnections) {
        other.findByGateway = async () => {
          throw new Error(`${other.kind} should not be read`);
        };
      }
    }

    // Action
    const connections = await registry.listKindForGateway(GatewayUsageKind.AppConnections, "gw-1");

    // Assert
    expect(connections).toEqual([{ id: "conn-1" }]);
  });

  test("should return exactly the pool kinds for a pool", async () => {
    // Setup
    const registry = new GatewayUsageRegistry();
    registerAll(registry, { [GatewayUsageKind.KubernetesAuths]: { byPool: { "pool-1": [{ id: "k8s-1" }] } } });

    // Action
    const resources = await registry.listForPool("pool-1");

    // Assert
    expect(resources).toEqual({
      kubernetesAuths: [{ id: "k8s-1" }],
      pkiDiscoveryConfigs: [],
      appConnections: [],
      dynamicSecrets: [],
      iacProjects: []
    });
  });

  test("should read one pool kind from its provider alone", async () => {
    // Setup
    const registry = new GatewayUsageRegistry();
    registerAll(registry, {
      [GatewayUsageKind.IacProjects]: { byPool: { "pool-1": [{ id: "project-1" }] } },
      [GatewayUsageKind.AppConnections]: { byPool: { "pool-1": [{ id: "conn-1" }] } }
    });

    // Action
    const projects = await registry.listKindForPool(GatewayUsageKind.IacProjects, "pool-1");

    // Assert
    expect(projects).toEqual([{ id: "project-1" }]);
  });

  test("should sum gateway counts across providers with one call per provider", async () => {
    // Setup
    const registry = new GatewayUsageRegistry();
    const providers = registerAll(registry, {
      [GatewayUsageKind.AppConnections]: { byGateway: { "gw-1": [{}], "gw-2": [{}, {}] } },
      [GatewayUsageKind.DynamicSecrets]: { byGateway: { "gw-1": [{}, {}, {}] } }
    });

    // Action
    const counts = await registry.countForGateways(["gw-1", "gw-2", "gw-3"]);

    // Assert
    expect(counts).toEqual(
      new Map([
        ["gw-1", 4],
        ["gw-2", 2],
        ["gw-3", 0]
      ])
    );
    for (const { countCalls } of providers) {
      expect(countCalls).toEqual([{ method: "countByGateways", ids: ["gw-1", "gw-2", "gw-3"] }]);
    }
  });

  test("should sum pool counts over the pool kinds only", async () => {
    // Setup
    const registry = new GatewayUsageRegistry();
    const providers = registerAll(registry, {
      [GatewayUsageKind.KubernetesAuths]: { byPool: { "pool-1": [{}] } },
      [GatewayUsageKind.AppConnections]: { byPool: { "pool-1": [{}, {}] } }
    });

    // Action
    const counts = await registry.countForPools(["pool-1", "pool-2"]);

    // Assert
    expect(counts).toEqual(
      new Map([
        ["pool-1", 3],
        ["pool-2", 0]
      ])
    );
    const poolCalls = providers.flatMap(({ countCalls }) => countCalls);
    expect(poolCalls).toHaveLength(POOL_USAGE_KINDS.length);
    expect(poolCalls.every((call) => call.method === "countByPools")).toBe(true);
  });

  test("should not call providers when no ids are given", async () => {
    // Setup
    const registry = new GatewayUsageRegistry();
    const providers = registerAll(registry);

    // Action
    const [gatewayCounts, poolCounts] = await Promise.all([registry.countForGateways([]), registry.countForPools([])]);

    // Assert
    expect(gatewayCounts.size).toBe(0);
    expect(poolCounts.size).toBe(0);
    expect(providers.flatMap(({ countCalls }) => countCalls)).toEqual([]);
  });
});

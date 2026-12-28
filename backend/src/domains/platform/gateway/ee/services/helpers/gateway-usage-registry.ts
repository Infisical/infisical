import {
  GatewayUsageKind,
  POOL_USAGE_KINDS,
  TGatewayConnectedResources,
  TGatewayPoolConnectedResources,
  TGatewayPoolUsageItems,
  TGatewayUsageItems,
  TGatewayUsageProvider,
  TGatewayUsageRegistry,
  TPoolUsageKind
} from "../../../ce/services/dependencies";
import { TGatewayUsageReader } from "../dependencies";

const POOL_KINDS = new Set<GatewayUsageKind>(POOL_USAGE_KINDS);

const zeroCounts = (ids: string[]) => new Map(ids.map((id) => [id, 0]));

const addCounts = (total: Map<string, number>, counts: Map<string, number>[]) => {
  for (const perProvider of counts) {
    for (const [id, count] of perProvider) {
      if (total.has(id)) total.set(id, (total.get(id) ?? 0) + count);
    }
  }
  return total;
};

// Consumers that store a gatewayId or gatewayPoolId register here before start(), which seals it. Delete guards and
// the "connected resources" views read only through it, so a kind nobody registered would silently read as unused:
// seal() refuses to start in that case.
export class GatewayUsageRegistry implements TGatewayUsageRegistry, TGatewayUsageReader {
  private readonly providers = new Map<GatewayUsageKind, TGatewayUsageProvider>();

  private sealed = false;

  registerUsageProvider(provider: TGatewayUsageProvider): void {
    if (this.sealed) {
      throw new Error(`Gateway usage provider "${provider.kind}" registered after the registry was sealed`);
    }
    if (this.providers.has(provider.kind)) {
      throw new Error(`Gateway usage provider "${provider.kind}" is already registered`);
    }
    this.providers.set(provider.kind, provider);
  }

  seal(): void {
    if (this.sealed) return;

    const missing = Object.values(GatewayUsageKind).filter((kind) => !this.providers.has(kind));
    if (missing.length) {
      throw new Error(`Gateway usage providers are missing for: ${missing.join(", ")}`);
    }

    const withoutPoolMethods = POOL_USAGE_KINDS.filter((kind) => {
      const provider = this.providers.get(kind);
      return !provider?.findByPool || !provider.countByPools;
    });
    if (withoutPoolMethods.length) {
      throw new Error(
        `Gateway usage providers must implement findByPool and countByPools for: ${withoutPoolMethods.join(", ")}`
      );
    }

    const unexpectedPoolMethods = [...this.providers.values()]
      .filter((provider) => !POOL_KINDS.has(provider.kind) && (!!provider.findByPool || !!provider.countByPools))
      .map((provider) => provider.kind);
    if (unexpectedPoolMethods.length) {
      throw new Error(
        `Gateway usage providers cannot bind to a pool, so must not implement pool methods: ${unexpectedPoolMethods.join(", ")}`
      );
    }

    this.sealed = true;
  }

  async listForGateway(gatewayId: string): Promise<TGatewayConnectedResources> {
    const entries = await Promise.all(
      Object.values(GatewayUsageKind).map(
        async (kind) => [kind, (await this.providers.get(kind)?.findByGateway(gatewayId)) ?? []] as const
      )
    );
    return Object.fromEntries(entries) as TGatewayConnectedResources;
  }

  async listKindForGateway<K extends GatewayUsageKind>(kind: K, gatewayId: string): Promise<TGatewayUsageItems[K][]> {
    const provider = this.providers.get(kind) as TGatewayUsageProvider<K> | undefined;
    return (await provider?.findByGateway(gatewayId)) ?? [];
  }

  async countForGateways(gatewayIds: string[]): Promise<Map<string, number>> {
    if (!gatewayIds.length) return new Map();
    const counts = await Promise.all(
      [...this.providers.values()].map((provider) => provider.countByGateways(gatewayIds))
    );
    return addCounts(zeroCounts(gatewayIds), counts);
  }

  async listForPool(poolId: string): Promise<TGatewayPoolConnectedResources> {
    const entries = await Promise.all(
      POOL_USAGE_KINDS.map(
        async (kind: TPoolUsageKind) => [kind, (await this.providers.get(kind)?.findByPool?.(poolId)) ?? []] as const
      )
    );
    return Object.fromEntries(entries) as TGatewayPoolConnectedResources;
  }

  async listKindForPool<K extends TPoolUsageKind>(kind: K, poolId: string): Promise<TGatewayPoolUsageItems[K][]> {
    const provider = this.providers.get(kind) as TGatewayUsageProvider<K> | undefined;
    return ((await provider?.findByPool?.(poolId)) ?? []) as TGatewayPoolUsageItems[K][];
  }

  async countForPools(poolIds: string[]): Promise<Map<string, number>> {
    if (!poolIds.length) return new Map();
    const counts = await Promise.all(
      POOL_USAGE_KINDS.map((kind) => this.providers.get(kind)?.countByPools?.(poolIds) ?? new Map<string, number>())
    );
    return addCounts(zeroCounts(poolIds), counts);
  }
}

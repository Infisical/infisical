import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";

import {
  TGatewayPoolRecord,
  TGatewayReadService,
  TGatewayRecord,
  TGatewayRootOrgUsage,
  TGatewayWithOrgName
} from "../../../ce/services/dependencies";
import { TGatewayPoolStore, TGatewayStore, TRelayStore } from "../dependencies";
import { oldestAndNewestRelease } from "../helpers/cli-release-version";

export class GatewayReadService implements TGatewayReadService {
  constructor(
    private readonly gatewayStore: TGatewayStore,
    private readonly gatewayPoolStore: TGatewayPoolStore,
    private readonly relayStore: TRelayStore
  ) {}

  async findGatewayById(
    { gatewayId, orgId }: { gatewayId: string; orgId?: string },
    options?: TReadOptions
  ): Promise<TGatewayRecord | null> {
    const gateway =
      orgId === undefined
        ? await this.gatewayStore.findById(gatewayId, options)
        : await this.gatewayStore.findInOrg({ id: gatewayId, orgId }, options);
    return gateway ? gateway.toJSON() : null;
  }

  async listGatewaysByIds({ orgId, gatewayIds }: { orgId: string; gatewayIds: string[] }): Promise<TGatewayRecord[]> {
    if (gatewayIds.length === 0) return [];
    const gateways = await this.gatewayStore.listByIds({ orgId, ids: gatewayIds });
    return gateways.map((gateway) => gateway.toJSON());
  }

  async getGatewayById(gatewayId: string): Promise<TGatewayWithOrgName> {
    const gateway = await this.gatewayStore.findWithOrgName(gatewayId);
    if (!gateway) throw new EntityNotFoundError({ message: `Gateway ${gatewayId} not found` });
    return gateway;
  }

  async findPoolById(
    { poolId, orgId }: { poolId: string; orgId?: string },
    options?: TReadOptions
  ): Promise<TGatewayPoolRecord | null> {
    const pool =
      orgId === undefined
        ? await this.gatewayPoolStore.findById(poolId, options)
        : await this.gatewayPoolStore.findInOrg({ id: poolId, orgId }, options);
    return pool ? pool.toJSON() : null;
  }

  async findGatewayByIdentity({
    identityId,
    orgId
  }: {
    identityId: string;
    orgId: string;
  }): Promise<TGatewayRecord | null> {
    const gateway = await this.gatewayStore.findByIdentity({ identityId, orgId });
    return gateway ? gateway.toJSON() : null;
  }

  async listPoolIdsForGateway(gatewayId: string, options?: TReadOptions): Promise<string[]> {
    return this.gatewayPoolStore.listPoolIdsForGateway(gatewayId, options);
  }

  async listGatewayNamesForAlert({
    orgId,
    gatewayIds
  }: {
    orgId: string;
    gatewayIds: string[];
  }): Promise<{ id: string; name: string }[]> {
    if (gatewayIds.length === 0) return [];
    // An empty result is terminal for the alert event, so a lagging replica must not produce one.
    const gateways = await this.gatewayStore.listByIds({ orgId, ids: gatewayIds }, { readFrom: ReadFrom.Primary });
    return gateways.map((gateway) => ({ id: gateway.id, name: gateway.name }));
  }

  async findGatewayForToken(gatewayId: string) {
    const gateway = await this.gatewayStore.findById(gatewayId);
    if (!gateway) return null;
    return { id: gateway.id, orgId: gateway.orgId, tokenVersion: gateway.tokenVersion };
  }

  async findRelayForToken(relayId: string) {
    const relay = await this.relayStore.findById(relayId);
    if (!relay) return null;
    return { id: relay.id, orgId: relay.orgId, tokenVersion: relay.tokenVersion };
  }

  async getUsageByRootOrg(): Promise<TGatewayRootOrgUsage[]> {
    const usage = await this.gatewayStore.listUsageByRootOrg();
    return usage.map(({ cliVersions, ...counts }) => ({ ...counts, ...oldestAndNewestRelease(cliVersions) }));
  }
}

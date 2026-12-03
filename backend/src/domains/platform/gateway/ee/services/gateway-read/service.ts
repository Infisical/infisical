import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";

import {
  TGatewayPoolRecord,
  TGatewayReadService,
  TGatewayRecord,
  TGatewayWithOrgName
} from "../../../ce/services/dependencies";
import { TGatewayPoolStore, TGatewayStore } from "../dependencies";

export class GatewayReadService implements TGatewayReadService {
  constructor(
    private readonly gatewayStore: TGatewayStore,
    private readonly gatewayPoolStore: TGatewayPoolStore
  ) {}

  async findGatewayById({ gatewayId, orgId }: { gatewayId: string; orgId?: string }): Promise<TGatewayRecord | null> {
    const gateway =
      orgId === undefined
        ? await this.gatewayStore.findById(gatewayId)
        : await this.gatewayStore.findInOrg({ id: gatewayId, orgId });
    return gateway ? gateway.toJSON() : null;
  }

  findGatewayWithOrgName(gatewayId: string): Promise<TGatewayWithOrgName | null> {
    return this.gatewayStore.findWithOrgName(gatewayId);
  }

  async findGatewayByName({ orgId, name }: { orgId: string; name: string }): Promise<TGatewayRecord | null> {
    const gateway = await this.gatewayStore.findByName({ orgId, name });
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

  async findPoolById({ poolId, orgId }: { poolId: string; orgId?: string }): Promise<TGatewayPoolRecord | null> {
    const pool =
      orgId === undefined
        ? await this.gatewayPoolStore.findById(poolId)
        : await this.gatewayPoolStore.findInOrg({ id: poolId, orgId });
    return pool ? pool.toJSON() : null;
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

  countReachableGateways(): Promise<number> {
    return this.gatewayStore.countReachable({ readFrom: ReadFrom.Primary });
  }
}

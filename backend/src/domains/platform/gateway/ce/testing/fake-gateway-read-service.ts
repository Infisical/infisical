import { randomUUID } from "node:crypto";

import { EntityNotFoundError } from "@app/domains/lib/errors";

import {
  TGatewayPoolRecord,
  TGatewayReadService,
  TGatewayRecord,
  TGatewayRootOrgUsage,
  TGatewayWithOrgName,
  TRelayRecord
} from "../services/dependencies";

// For tests of code that reads gateways and pools. Seed rows with addGateway, addPool and setOrgName; fields left out
// get defaults.
export class FakeGatewayReadService implements TGatewayReadService {
  readonly gateways = new Map<string, TGatewayRecord>();

  readonly pools = new Map<string, TGatewayPoolRecord>();

  // gatewayId -> the pool ids it is a member of.
  readonly poolMemberships = new Map<string, string[]>();

  // Only what the token check reads.
  readonly relays = new Map<string, Pick<TRelayRecord, "id" | "orgId" | "tokenVersion">>();

  // orgId -> name, for the reads that return the org's name.
  readonly orgNames = new Map<string, string>();

  // Returned as is by getUsageByRootOrg.
  usageByRootOrg: TGatewayRootOrgUsage[] = [];

  addGateway(gateway: Partial<TGatewayRecord> & { orgId: string }): TGatewayRecord {
    const now = new Date();
    const id = gateway.id ?? randomUUID();
    const record: TGatewayRecord = {
      id,
      name: `gateway-${id}`,
      createdAt: now,
      updatedAt: now,
      identityId: null,
      relayId: null,
      heartbeat: null,
      tokenVersion: 0,
      ...gateway
    };
    this.gateways.set(record.id, record);
    return record;
  }

  addPool(pool: Partial<TGatewayPoolRecord> & { orgId: string }): TGatewayPoolRecord {
    const now = new Date();
    const id = pool.id ?? randomUUID();
    const record: TGatewayPoolRecord = { id, name: `pool-${id}`, createdAt: now, updatedAt: now, ...pool };
    this.pools.set(record.id, record);
    return record;
  }

  setOrgName(orgId: string, name: string) {
    this.orgNames.set(orgId, name);
    return this;
  }

  async findGatewayById({ gatewayId, orgId }: { gatewayId: string; orgId?: string }) {
    const gateway = this.gateways.get(gatewayId);
    if (!gateway || (orgId !== undefined && gateway.orgId !== orgId)) return null;
    return { ...gateway };
  }

  async listGatewaysByIds({ orgId, gatewayIds }: { orgId: string; gatewayIds: string[] }) {
    return gatewayIds.flatMap((id) => {
      const gateway = this.gateways.get(id);
      return gateway && gateway.orgId === orgId ? [{ ...gateway }] : [];
    });
  }

  async getGatewayById(gatewayId: string): Promise<TGatewayWithOrgName> {
    const gateway = this.gateways.get(gatewayId);
    if (!gateway) throw new EntityNotFoundError({ message: `Gateway ${gatewayId} not found` });
    return { ...gateway, orgName: this.orgNames.get(gateway.orgId) ?? "" };
  }

  async findPoolById({ poolId, orgId }: { poolId: string; orgId?: string }) {
    const pool = this.pools.get(poolId);
    if (!pool || (orgId !== undefined && pool.orgId !== orgId)) return null;
    return { ...pool };
  }

  async findGatewayByIdentity({ identityId, orgId }: { identityId: string; orgId: string }) {
    const gateway = [...this.gateways.values()].find(
      (candidate) => candidate.identityId === identityId && candidate.orgId === orgId
    );
    return gateway ? { ...gateway } : null;
  }

  async listPoolIdsForGateway(gatewayId: string) {
    return [...(this.poolMemberships.get(gatewayId) ?? [])];
  }

  async listGatewayNamesForAlert(input: { orgId: string; gatewayIds: string[] }) {
    const gateways = await this.listGatewaysByIds(input);
    return gateways.map(({ id, name }) => ({ id, name }));
  }

  async findGatewayForToken(gatewayId: string) {
    const gateway = this.gateways.get(gatewayId);
    return gateway ? { id: gateway.id, orgId: gateway.orgId, tokenVersion: gateway.tokenVersion } : null;
  }

  async findRelayForToken(relayId: string) {
    const relay = this.relays.get(relayId);
    return relay ? { ...relay } : null;
  }

  async getUsageByRootOrg() {
    return this.usageByRootOrg.map((usage) => ({ ...usage }));
  }
}

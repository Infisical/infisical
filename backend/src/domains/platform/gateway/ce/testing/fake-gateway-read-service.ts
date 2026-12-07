import { randomUUID } from "node:crypto";

import { EntityNotFoundError } from "@app/domains/lib/errors";

import {
  TGatewayPoolRecord,
  TGatewayReadService,
  TGatewayRecord,
  TGatewayWithOrgName,
  TRelayRecord
} from "../services/dependencies";

// For tests of code that reads gateways and pools. Seed rows with addGateway, addPool and setOrgName; fields left out
// get defaults.
export class FakeGatewayReadService implements TGatewayReadService {
  readonly gateways = new Map<string, TGatewayRecord>();

  readonly pools = new Map<string, TGatewayPoolRecord>();

  // Only what the token check reads.
  readonly relays = new Map<string, Pick<TRelayRecord, "id" | "orgId" | "tokenVersion">>();

  // orgId -> name, for the reads that return the org's name.
  readonly orgNames = new Map<string, string>();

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

  async findGatewayWithOrgName(gatewayId: string): Promise<TGatewayWithOrgName | null> {
    const gateway = this.gateways.get(gatewayId);
    if (!gateway) return null;
    return { ...gateway, orgName: this.orgNames.get(gateway.orgId) ?? "" };
  }

  async findGatewayByName({ orgId, name }: { orgId: string; name: string }) {
    const gateway = [...this.gateways.values()].find((row) => row.orgId === orgId && row.name === name);
    return gateway ? { ...gateway } : null;
  }

  async listGatewaysByIds({ orgId, gatewayIds }: { orgId: string; gatewayIds: string[] }) {
    return gatewayIds.flatMap((id) => {
      const gateway = this.gateways.get(id);
      return gateway && gateway.orgId === orgId ? [{ ...gateway }] : [];
    });
  }

  async getGatewayById(gatewayId: string) {
    const gateway = await this.findGatewayWithOrgName(gatewayId);
    if (!gateway) throw new EntityNotFoundError({ message: `Gateway ${gatewayId} not found` });
    return gateway;
  }

  async findPoolById({ poolId, orgId }: { poolId: string; orgId?: string }) {
    const pool = this.pools.get(poolId);
    if (!pool || (orgId !== undefined && pool.orgId !== orgId)) return null;
    return { ...pool };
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
}

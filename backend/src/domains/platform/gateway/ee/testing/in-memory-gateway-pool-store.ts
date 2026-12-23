import { randomUUID } from "node:crypto";

import { TGatewayPoolMemberships } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { DatabaseError } from "@app/lib/errors";

import { TGatewayRecord } from "../../ce/services/dependencies";
import { Gateway } from "../models/gateway";
import { GatewayPool, TGatewayPoolRecord } from "../models/gateway-pool";
import { TGatewayPoolStore } from "../services/dependencies";
import { InMemoryGatewayStore } from "./in-memory-gateway-store";

type TPoolWithDetails = Awaited<ReturnType<TGatewayPoolStore["listByOrgWithDetails"]>>[number];
type TPoolMember = Awaited<ReturnType<TGatewayPoolStore["listMembers"]>>[number];

type TGatewayPoolStoreState = {
  pools: Map<string, TGatewayPoolRecord>;
  memberships: Map<string, TGatewayPoolMemberships>;
  referenced: Set<string>;
};

// Reads gateways from the in-memory gateway store, the way Postgres joins gateways_v2. A membership whose gateway is
// gone is skipped, as the foreign key cascade would have removed it. referenceFromConsumer stands in for a consumer
// row whose foreign key keeps the pool from being deleted.
export class InMemoryGatewayPoolStore implements TGatewayPoolStore {
  private state: TGatewayPoolStoreState = { pools: new Map(), memberships: new Map(), referenced: new Set() };

  constructor(private readonly gatewayStore: InMemoryGatewayStore) {}

  referenceFromConsumer(poolId: string): void {
    this.state.referenced.add(poolId);
  }

  async findById(id: string): Promise<GatewayPool | null> {
    const row = this.state.pools.get(id);
    return row ? GatewayPool.restore(row) : null;
  }

  async findInOrg({ id, orgId }: { id: string; orgId: string }): Promise<GatewayPool | null> {
    const row = this.state.pools.get(id);
    return row && row.orgId === orgId ? GatewayPool.restore(row) : null;
  }

  async listByOrgWithDetails(orgId: string): Promise<TPoolWithDetails[]> {
    const now = new Date();
    return [...this.state.pools.values()]
      .filter((pool) => pool.orgId === orgId)
      .sort((a, b) => Number(a.name > b.name) - Number(a.name < b.name))
      .map((pool) => {
        const members = this.memberGateways(pool.id);
        return {
          ...GatewayPool.restore(pool).toJSON(),
          memberCount: members.length,
          healthyMemberCount: members.filter((gateway) => Gateway.restore(gateway).isReachable(now)).length,
          memberGatewayIds: members.map((gateway) => gateway.id).sort()
        };
      });
  }

  async listMembers(poolId: string): Promise<TPoolMember[]> {
    return this.memberGateways(poolId).map(
      ({ id, name, relayId, heartbeat, heartbeatTTL, directAddress, directHeartbeat }) => ({
        id,
        name,
        relayId,
        heartbeat,
        heartbeatTTL,
        directAddress,
        directHeartbeat
      })
    );
  }

  async listHealthyMembers(poolId: string): Promise<TGatewayRecord[]> {
    const now = new Date();
    return this.memberGateways(poolId).filter((gateway) => Gateway.restore(gateway).isReachable(now));
  }

  async listPoolIdsForGateway(gatewayId: string): Promise<string[]> {
    if (!this.gatewayStore.findRecord(gatewayId)) return [];
    return [...this.state.memberships.values()]
      .filter((membership) => membership.gatewayId === gatewayId)
      .map((membership) => membership.gatewayPoolId);
  }

  async countInOrgTree(rootOrgId: string): Promise<number> {
    return [...this.state.pools.values()].filter((pool) => this.gatewayStore.rootOrgOf(pool.orgId) === rootOrgId)
      .length;
  }

  async insert(pool: GatewayPool): Promise<void> {
    if (this.state.pools.has(pool.id)) throw new Error(`Gateway pool ${pool.id} already exists`);
    this.assertNameFree(pool.orgId, pool.name, pool.id);
    this.state.pools.set(pool.id, pool.toJSON());
  }

  async rename(id: string, name: string): Promise<GatewayPool | null> {
    const row = this.state.pools.get(id);
    if (!row) return null;
    this.assertNameFree(row.orgId, name, id);
    const updated = { ...row, name, updatedAt: new Date() };
    this.state.pools.set(id, updated);
    return GatewayPool.restore(updated);
  }

  async delete(pool: GatewayPool): Promise<void> {
    if (this.state.referenced.has(pool.id)) {
      throw new RuleViolationError({
        message: `Cannot delete pool "${pool.name}" because it is referenced by one or more consumer configurations. Remove the pool reference from those configs first.`
      });
    }
    this.state.pools.delete(pool.id);
    for (const [id, membership] of this.state.memberships) {
      if (membership.gatewayPoolId === pool.id) this.state.memberships.delete(id);
    }
  }

  async addMember({ poolId, gatewayId }: { poolId: string; gatewayId: string }): Promise<TGatewayPoolMemberships> {
    if (!this.state.pools.has(poolId) || !this.gatewayStore.findRecord(gatewayId)) {
      throw new DatabaseError({ error: new Error("foreign key violation"), name: "AddGatewayPoolMember" });
    }
    if (this.findMembership(poolId, gatewayId)) {
      throw new RuleViolationError({ message: "This gateway is already a member of the pool." });
    }
    const now = new Date();
    const membership = { id: randomUUID(), gatewayPoolId: poolId, gatewayId, createdAt: now, updatedAt: now };
    this.state.memberships.set(membership.id, membership);
    return { ...membership };
  }

  async removeMember({
    poolId,
    gatewayId
  }: {
    poolId: string;
    gatewayId: string;
  }): Promise<TGatewayPoolMemberships | null> {
    const membership = this.findMembership(poolId, gatewayId);
    if (!membership) return null;
    this.state.memberships.delete(membership.id);
    return { ...membership };
  }

  snapshot(): unknown {
    return {
      pools: new Map(this.state.pools),
      memberships: new Map(this.state.memberships),
      referenced: new Set(this.state.referenced)
    };
  }

  restore(snapshot: unknown): void {
    const { pools, memberships, referenced } = snapshot as TGatewayPoolStoreState;
    this.state = { pools: new Map(pools), memberships: new Map(memberships), referenced: new Set(referenced) };
  }

  private assertNameFree(orgId: string, name: string, poolId: string): void {
    const taken = [...this.state.pools.values()].some(
      (pool) => pool.orgId === orgId && pool.name === name && pool.id !== poolId
    );
    if (taken) {
      throw new RuleViolationError({ message: `A gateway pool named "${name}" already exists in this organization.` });
    }
  }

  // Drops memberships of deleted gateways first, as the cascade would have.
  private findMembership(poolId: string, gatewayId: string): TGatewayPoolMemberships | undefined {
    return [...this.state.memberships.values()].find(
      (membership) =>
        membership.gatewayPoolId === poolId &&
        membership.gatewayId === gatewayId &&
        this.gatewayStore.findRecord(gatewayId) !== undefined
    );
  }

  private memberGateways(poolId: string): TGatewayRecord[] {
    return [...this.state.memberships.values()]
      .filter((membership) => membership.gatewayPoolId === poolId)
      .map((membership) => this.gatewayStore.findRecord(membership.gatewayId))
      .filter((gateway): gateway is TGatewayRecord => gateway !== undefined)
      .map((gateway) => Gateway.restore(gateway).toJSON());
  }
}

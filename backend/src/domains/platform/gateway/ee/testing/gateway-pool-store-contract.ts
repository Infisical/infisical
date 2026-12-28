import { randomUUID } from "node:crypto";

import { Gateway } from "../models/gateway";
import { GatewayPool } from "../models/gateway-pool";
import { TGatewayPoolStore, TGatewayStore } from "../services/dependencies";
import { InMemoryGatewayPoolStore } from "./in-memory-gateway-pool-store";
import { InMemoryGatewayStore } from "./in-memory-gateway-store";

// The pool store joins gateways, so each backend hands over a gateway store writing to the same place.
export type TGatewayPoolStoreFixture = {
  gatewayPoolStore: TGatewayPoolStore;
  gatewayStore: TGatewayStore;
  newOrg: () => Promise<string>;
  newSubOrg: (rootOrgId: string) => Promise<string>;
};

export const inMemoryGatewayPoolStoreFixture = async (): Promise<TGatewayPoolStoreFixture> => {
  const gatewayStore = new InMemoryGatewayStore();
  return {
    gatewayStore,
    gatewayPoolStore: new InMemoryGatewayPoolStore(gatewayStore),
    newOrg: async () => randomUUID(),
    newSubOrg: async (rootOrgId) => {
      const id = randomUUID();
      gatewayStore.seedOrganization(id, `org-${id.slice(0, 8)}`, rootOrgId);
      return id;
    }
  };
};

const suffix = () => randomUUID().slice(0, 8);

export const describeGatewayPoolStoreContract = (name: string, setup: () => Promise<TGatewayPoolStoreFixture>) => {
  describe(`GatewayPoolStore contract: ${name}`, () => {
    const newPool = async (fixture: TGatewayPoolStoreFixture, orgId: string, poolName = `pool-${suffix()}`) => {
      const pool = GatewayPool.create({ orgId, name: poolName });
      await fixture.gatewayPoolStore.insert(pool);
      return pool;
    };

    // probedAt null leaves the gateway unprobed, so never reachable.
    const newMember = async (fixture: TGatewayPoolStoreFixture, pool: GatewayPool, probedAt: Date | null) => {
      const gateway = Gateway.create({ orgId: pool.orgId, name: `gw-${suffix()}` });
      await fixture.gatewayStore.insert(gateway);
      await fixture.gatewayStore.writeTransports({
        id: gateway.id,
        tokenVersion: 0,
        transports: { relayId: null, directAddress: "gw.internal:8443", heartbeat: null, directHeartbeat: null }
      });
      if (probedAt) {
        await fixture.gatewayStore.recordProbe(gateway.id, { transport: "direct", at: probedAt, heartbeatTTL: 180 });
      }
      await fixture.gatewayPoolStore.addMember({ poolId: pool.id, gatewayId: gateway.id });
      return gateway;
    };

    describe("GatewayPoolStore.countInOrgTree", () => {
      test("should count the pools of the root org and its sub-orgs, not another org's", async () => {
        // Setup
        const fixture = await setup();
        const rootOrgId = await fixture.newOrg();
        await newPool(fixture, rootOrgId);
        await newPool(fixture, await fixture.newSubOrg(rootOrgId));
        await newPool(fixture, await fixture.newOrg());

        // Action
        const count = await fixture.gatewayPoolStore.countInOrgTree(rootOrgId);

        // Assert
        expect(count).toBe(2);
      });
    });

    describe("GatewayPoolStore.insert", () => {
      test("should insert a pool and find it by id and in its org only", async () => {
        // Setup
        const fixture = await setup();
        const orgId = await fixture.newOrg();
        const otherOrgId = await fixture.newOrg();

        // Action
        const pool = await newPool(fixture, orgId);

        // Assert
        expect((await fixture.gatewayPoolStore.findById(pool.id))?.toJSON()).toEqual(pool.toJSON());
        expect((await fixture.gatewayPoolStore.findInOrg({ id: pool.id, orgId }))?.toJSON()).toEqual(pool.toJSON());
        expect(await fixture.gatewayPoolStore.findInOrg({ id: pool.id, orgId: otherOrgId })).toBeNull();
        expect(await fixture.gatewayPoolStore.findById("not-a-uuid")).toBeNull();
      });

      test("should refuse a second pool with the same name in the org", async () => {
        // Setup
        const fixture = await setup();
        const orgId = await fixture.newOrg();
        const pool = await newPool(fixture, orgId);

        // Action
        const duplicate = fixture.gatewayPoolStore.insert(GatewayPool.create({ orgId, name: pool.name }));

        // Assert
        await expect(duplicate).rejects.toThrow(
          `A gateway pool named "${pool.name}" already exists in this organization.`
        );
        expect(await fixture.gatewayPoolStore.listByOrgWithDetails(orgId)).toHaveLength(1);
      });
    });

    describe("GatewayPoolStore.rename", () => {
      test("should rename a pool, refuse a taken name and return null for a missing pool", async () => {
        // Setup
        const fixture = await setup();
        const orgId = await fixture.newOrg();
        const pool = await newPool(fixture, orgId);
        const other = await newPool(fixture, orgId);
        const newName = `pool-${suffix()}`;

        // Action
        const renamed = await fixture.gatewayPoolStore.rename(pool.id, newName);

        // Assert
        expect(renamed?.name).toBe(newName);
        await expect(fixture.gatewayPoolStore.rename(pool.id, other.name)).rejects.toThrow(
          `A gateway pool named "${other.name}" already exists in this organization.`
        );
        expect(await fixture.gatewayPoolStore.rename(randomUUID(), `pool-${suffix()}`)).toBeNull();
      });
    });

    describe("GatewayPoolStore.addMember", () => {
      test("should add a gateway once and refuse it a second time", async () => {
        // Setup
        const fixture = await setup();
        const pool = await newPool(fixture, await fixture.newOrg());
        const gateway = Gateway.create({ orgId: pool.orgId, name: `gw-${suffix()}` });
        await fixture.gatewayStore.insert(gateway);

        // Action
        const membership = await fixture.gatewayPoolStore.addMember({ poolId: pool.id, gatewayId: gateway.id });

        // Assert
        expect(membership).toMatchObject({ gatewayPoolId: pool.id, gatewayId: gateway.id });
        await expect(fixture.gatewayPoolStore.addMember({ poolId: pool.id, gatewayId: gateway.id })).rejects.toThrow(
          "This gateway is already a member of the pool."
        );
      });
    });

    describe("GatewayPoolStore.removeMember", () => {
      test("should return the removed membership, then null when the gateway is no longer a member", async () => {
        // Setup
        const fixture = await setup();
        const pool = await newPool(fixture, await fixture.newOrg());
        const gateway = await newMember(fixture, pool, null);

        // Action
        const removed = await fixture.gatewayPoolStore.removeMember({ poolId: pool.id, gatewayId: gateway.id });

        // Assert
        expect(removed).toMatchObject({ gatewayPoolId: pool.id, gatewayId: gateway.id });
        expect(await fixture.gatewayPoolStore.removeMember({ poolId: pool.id, gatewayId: gateway.id })).toBeNull();
        expect(await fixture.gatewayPoolStore.listMembers(pool.id)).toEqual([]);
      });
    });

    describe("GatewayPoolStore.listMembers", () => {
      test("should list each member with the columns the detail view shows", async () => {
        // Setup
        const fixture = await setup();
        const pool = await newPool(fixture, await fixture.newOrg());
        const probedAt = new Date();
        const gateway = await newMember(fixture, pool, probedAt);

        // Action
        const members = await fixture.gatewayPoolStore.listMembers(pool.id);

        // Assert
        expect(members).toEqual([
          {
            id: gateway.id,
            name: gateway.name,
            relayId: null,
            heartbeat: null,
            heartbeatTTL: 180,
            directAddress: "gw.internal:8443",
            directHeartbeat: probedAt
          }
        ]);
      });
    });

    describe("GatewayPoolStore.listHealthyMembers", () => {
      test("should list only the members reachable now", async () => {
        // Setup
        const fixture = await setup();
        const pool = await newPool(fixture, await fixture.newOrg());
        const healthy = await newMember(fixture, pool, new Date());
        await newMember(fixture, pool, new Date(Date.now() - 2 * 60 * 60 * 1000));
        await newMember(fixture, pool, null);

        // Action
        const members = await fixture.gatewayPoolStore.listHealthyMembers(pool.id);

        // Assert
        expect(members.map((member) => member.id)).toEqual([healthy.id]);
        expect(members[0]).toEqual((await fixture.gatewayStore.findById(healthy.id))?.toJSON());
      });
    });

    describe("GatewayPoolStore.listPoolIdsForGateway", () => {
      test("should list every pool the gateway is a member of", async () => {
        // Setup
        const fixture = await setup();
        const orgId = await fixture.newOrg();
        const first = await newPool(fixture, orgId);
        const second = await newPool(fixture, orgId);
        await newPool(fixture, orgId);
        const gateway = await newMember(fixture, first, null);
        await fixture.gatewayPoolStore.addMember({ poolId: second.id, gatewayId: gateway.id });

        // Action
        const poolIds = await fixture.gatewayPoolStore.listPoolIdsForGateway(gateway.id);

        // Assert
        expect(poolIds.sort()).toEqual([first.id, second.id].sort());
      });

      test("should return nothing for a gateway in no pool or an id that is not a uuid", async () => {
        // Setup
        const fixture = await setup();
        const gateway = Gateway.create({ orgId: await fixture.newOrg(), name: `gw-${suffix()}` });
        await fixture.gatewayStore.insert(gateway);

        // Action and assert
        expect(await fixture.gatewayPoolStore.listPoolIdsForGateway(gateway.id)).toEqual([]);
        expect(await fixture.gatewayPoolStore.listPoolIdsForGateway("not-a-uuid")).toEqual([]);
      });
    });

    describe("GatewayPoolStore.listByOrgWithDetails", () => {
      test("should list the org's pools by name with member and healthy member counts", async () => {
        // Setup
        const fixture = await setup();
        const orgId = await fixture.newOrg();
        const tag = suffix();
        const second = await newPool(fixture, orgId, `pool-b-${tag}`);
        const first = await newPool(fixture, orgId, `pool-a-${tag}`);
        const members = [await newMember(fixture, second, new Date()), await newMember(fixture, second, null)];
        await newPool(fixture, await fixture.newOrg());

        // Action
        const pools = await fixture.gatewayPoolStore.listByOrgWithDetails(orgId);

        // Assert
        expect(pools).toEqual([
          { ...first.toJSON(), memberCount: 0, healthyMemberCount: 0, memberGatewayIds: [] },
          {
            ...second.toJSON(),
            memberCount: 2,
            healthyMemberCount: 1,
            memberGatewayIds: members.map((member) => member.id).sort()
          }
        ]);
      });
    });

    describe("GatewayPoolStore.delete", () => {
      test("should delete the pool and its memberships", async () => {
        // Setup
        const fixture = await setup();
        const pool = await newPool(fixture, await fixture.newOrg());
        await newMember(fixture, pool, null);

        // Action
        await fixture.gatewayPoolStore.delete(pool);

        // Assert
        expect(await fixture.gatewayPoolStore.findById(pool.id)).toBeNull();
        expect(await fixture.gatewayPoolStore.listMembers(pool.id)).toEqual([]);
      });

      test("should drop a deleted gateway from its pools", async () => {
        // Setup
        const fixture = await setup();
        const pool = await newPool(fixture, await fixture.newOrg());
        const gateway = await newMember(fixture, pool, new Date());

        // Action
        await fixture.gatewayStore.delete(gateway.id);

        // Assert
        expect(await fixture.gatewayPoolStore.listMembers(pool.id)).toEqual([]);
        expect((await fixture.gatewayPoolStore.listByOrgWithDetails(pool.orgId))[0]).toMatchObject({
          memberCount: 0,
          memberGatewayIds: []
        });
      });
    });
  });
};

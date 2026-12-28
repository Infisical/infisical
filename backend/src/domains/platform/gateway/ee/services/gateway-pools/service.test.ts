import { createMongoAbility, MongoAbility } from "@casl/ability";

import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  OrgPermissionGatewayPoolActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { ResourceAuthMethodType, ResourceType, TResourceRef } from "@app/domains/platform/resource-auth/ce/module";
import { FakeResourceAuthMethodService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-auth-method-service";

import { TGatewayPoolConnectedResources } from "../../../ce/services/dependencies";
import { Gateway } from "../../models/gateway";
import { GatewayPool } from "../../models/gateway-pool";
import { InMemoryGatewayPoolStore } from "../../testing/in-memory-gateway-pool-store";
import { InMemoryGatewayStore } from "../../testing/in-memory-gateway-store";
import { TGatewayUsageReader } from "../dependencies";
import { GatewayPoolService } from "./service";

const ORG_ID = "org-id";
const OTHER_ORG_ID = "other-org-id";
const PLAN_MESSAGE = "Your current plan does not support gateway pools. Please upgrade to an Enterprise plan.";

const actor = {
  principal: { type: "user", id: "actor-id" },
  org: { id: ORG_ID, rootOrgId: ORG_ID }
} as unknown as TActorContext;

const allPoolActions = Object.values(OrgPermissionGatewayPoolActions);

const abilityFor = (actions: OrgPermissionGatewayPoolActions[]) =>
  createMongoAbility<MongoAbility>([{ action: actions, subject: OrgPermissionSubjects.GatewayPool }]);

const emptyPoolResources = (): TGatewayPoolConnectedResources => ({
  kubernetesAuths: [],
  pkiDiscoveryConfigs: [],
  appConnections: [],
  dynamicSecrets: [],
  iacProjects: []
});

const setup = ({
  actions = allPoolActions,
  gatewayPool = true,
  poolCap = null
}: { actions?: OrgPermissionGatewayPoolActions[]; gatewayPool?: boolean; poolCap?: number | null } = {}) => {
  const gatewayStore = new InMemoryGatewayStore();
  const gatewayPoolStore = new InMemoryGatewayPoolStore(gatewayStore);
  const events: string[] = [];

  const permissionCalls: Parameters<TOrgPermissionService["getOrgPermission"]>[0][] = [];
  const orgPermissionService = new FakeOrgPermissionService();
  orgPermissionService.getOrgPermission = async (input) => {
    events.push("permission");
    permissionCalls.push(input);
    return ActorPermission.of({ rules: abilityFor(actions).rules, usesNewPrivilegeSystem: true }) as never;
  };

  const licenseService = new FakeLicenseService().setPlan(ORG_ID, {
    gatewayPool,
    platformGatewayPoolsPerOrgLimit: poolCap
  });
  const getPlan = licenseService.getPlan.bind(licenseService);
  licenseService.getPlan = async (orgId: string) => {
    events.push("plan");
    return getPlan(orgId);
  };

  const countCalls: string[][] = [];
  const usageCounts = new Map<string, number>();
  const usageResources = new Map<string, TGatewayPoolConnectedResources>();
  const notUsed = async (): Promise<never> => {
    throw new Error("not used by GatewayPoolService");
  };
  const usageReader: TGatewayUsageReader = {
    countForPools: async (poolIds: string[]) => {
      countCalls.push(poolIds);
      return new Map(poolIds.map((id) => [id, usageCounts.get(id) ?? 0]));
    },
    listForPool: async (poolId: string) => usageResources.get(poolId) ?? emptyPoolResources(),
    listKindForPool: async (kind, poolId) => (usageResources.get(poolId) ?? emptyPoolResources())[kind],
    listForGateway: notUsed,
    listKindForGateway: notUsed,
    countForGateways: notUsed
  };

  const resourceAuthMethodService = new FakeResourceAuthMethodService();

  const poolService = new GatewayPoolService(
    gatewayPoolStore,
    gatewayStore,
    usageReader,
    orgPermissionService,
    licenseService,
    resourceAuthMethodService
  );

  const seedPool = async (name = "pool", orgId = ORG_ID) => {
    const pool = GatewayPool.create({ orgId, name });
    await gatewayPoolStore.insert(pool);
    return pool;
  };
  const seedGateway = async (name = "gw", orgId = ORG_ID) => {
    const gateway = Gateway.create({ orgId, name });
    await gatewayStore.insert(gateway);
    return gateway;
  };
  const reviewThroughPool = (resource: TResourceRef, gatewayPoolId: string) =>
    resourceAuthMethodService.state.saveBinding({
      id: resourceAuthMethodService.state.nextId("binding"),
      resource,
      view: { method: ResourceAuthMethodType.Kubernetes } as never,
      kubernetesProxy: { gatewayV2Id: null, gatewayPoolId }
    });

  return {
    poolService,
    gatewayStore,
    gatewayPoolStore,
    events,
    permissionCalls,
    countCalls,
    usageCounts,
    usageResources,
    seedPool,
    seedGateway,
    reviewThroughPool
  };
};

describe("GatewayPoolService.createGatewayPool", () => {
  test("should check the permission, then the plan", async () => {
    // Setup
    const h = setup({ gatewayPool: false });

    // Action
    const created = h.poolService.createGatewayPool({ name: "pool", actor });

    // Assert
    await expect(created).rejects.toThrow(new RuleViolationError({ message: PLAN_MESSAGE }));
    expect(h.events).toEqual(["permission", "plan"]);
    expect(h.permissionCalls).toEqual([{ actor }]);
  });

  test("should refuse without CreateGatewayPools", async () => {
    // Setup
    const h = setup({ actions: [OrgPermissionGatewayPoolActions.ListGatewayPools] });

    // Action
    const created = h.poolService.createGatewayPool({ name: "pool", actor });

    // Assert
    await expect(created).rejects.toThrow(PermissionDeniedError);
    expect(h.events).toEqual(["permission"]);
  });

  test("should create a pool in the actor's org", async () => {
    // Setup
    const h = setup();

    // Action
    const pool = await h.poolService.createGatewayPool({ name: "pool", actor });

    // Assert
    expect(pool).toMatchObject({ orgId: ORG_ID, name: "pool" });
    expect((await h.gatewayPoolStore.findById(pool.id))?.name).toBe("pool");
  });

  test("should refuse a duplicate name with the legacy message", async () => {
    // Setup
    const h = setup();
    await h.seedPool("pool");

    // Action
    const created = h.poolService.createGatewayPool({ name: "pool", actor });

    // Assert
    await expect(created).rejects.toThrow(
      new RuleViolationError({ message: 'A gateway pool named "pool" already exists in this organization.' })
    );
  });
});

describe("GatewayPoolService.createGatewayPool resource limit", () => {
  test("should refuse a pool past the plan's cap, counting the sub-orgs too", async () => {
    // Setup
    const h = setup({ poolCap: 2 });
    h.gatewayStore.seedOrganization("sub-org-id", "sub", ORG_ID);
    await h.seedPool("root-pool");
    await h.seedPool("sub-pool", "sub-org-id");

    // Action
    const created = h.poolService.createGatewayPool({ name: "one-too-many", actor });

    // Assert
    await expect(created).rejects.toThrow(
      "Your organization and its sub-organizations already have the maximum of 2 gateway pools. Delete gateway pools you no longer use before creating another."
    );
    expect(await h.gatewayPoolStore.countInOrgTree(ORG_ID)).toBe(2);
  });

  test("should allow pools up to the plan's cap", async () => {
    // Setup
    const h = setup({ poolCap: 2 });
    await h.seedPool("first");

    // Action
    await h.poolService.createGatewayPool({ name: "last-slot", actor });

    // Assert
    expect(await h.gatewayPoolStore.countInOrgTree(ORG_ID)).toBe(2);
  });

  test("should not count pools when the plan has no cap", async () => {
    // Setup
    const h = setup();
    const countSpy = vi.spyOn(h.gatewayPoolStore, "countInOrgTree");

    // Action
    await h.poolService.createGatewayPool({ name: "uncapped", actor });

    // Assert
    expect(countSpy).not.toHaveBeenCalled();
  });
});

describe("GatewayPoolService.listGatewayPools", () => {
  test("should add connected resource counts with one batched call", async () => {
    // Setup
    const h = setup({ gatewayPool: false });
    const first = await h.seedPool("a-pool");
    const second = await h.seedPool("b-pool");
    await h.seedPool("elsewhere", OTHER_ORG_ID);
    h.usageCounts.set(first.id, 3);

    // Action
    const pools = await h.poolService.listGatewayPools(actor);

    // Assert
    expect(pools.map(({ name, connectedResourcesCount }) => ({ name, connectedResourcesCount }))).toEqual([
      { name: "a-pool", connectedResourcesCount: 3 },
      { name: "b-pool", connectedResourcesCount: 0 }
    ]);
    expect(pools[0]).toMatchObject({ memberCount: 0, healthyMemberCount: 0, memberGatewayIds: [] });
    expect(h.countCalls).toEqual([[first.id, second.id]]);
    expect(h.events).toEqual(["permission"]);
  });

  test("should not read usage when the org has no pools", async () => {
    // Setup
    const h = setup();

    // Action
    const pools = await h.poolService.listGatewayPools(actor);

    // Assert
    expect(pools).toEqual([]);
    expect(h.countCalls).toEqual([]);
  });
});

describe("GatewayPoolService.getGatewayPoolById", () => {
  test("should return the pool with its members", async () => {
    // Setup
    const h = setup();
    const pool = await h.seedPool();
    const gateway = await h.seedGateway();
    await h.gatewayPoolStore.addMember({ poolId: pool.id, gatewayId: gateway.id });

    // Action
    const found = await h.poolService.getGatewayPoolById({ poolId: pool.id, actor });

    // Assert
    expect(found).toMatchObject({ id: pool.id, name: "pool", orgId: ORG_ID });
    expect(found.gateways.map(({ id, name }) => ({ id, name }))).toEqual([{ id: gateway.id, name: "gw" }]);
  });

  test("should 404 a pool of another org", async () => {
    // Setup
    const h = setup();
    const pool = await h.seedPool("pool", OTHER_ORG_ID);

    // Action
    const found = h.poolService.getGatewayPoolById({ poolId: pool.id, actor });

    // Assert
    await expect(found).rejects.toThrow(
      new EntityNotFoundError({ message: `Gateway pool with ID ${pool.id} not found` })
    );
  });
});

describe("GatewayPoolService.updateGatewayPool", () => {
  test("should rename the pool after the permission and plan checks", async () => {
    // Setup
    const h = setup();
    const pool = await h.seedPool("old");

    // Action
    const updated = await h.poolService.updateGatewayPool({ poolId: pool.id, name: "new", actor });

    // Assert
    expect(updated.name).toBe("new");
    expect(h.events).toEqual(["permission", "plan"]);
  });

  test("should return the pool unchanged when no name is given", async () => {
    // Setup
    const h = setup();
    const pool = await h.seedPool("same");

    // Action
    const updated = await h.poolService.updateGatewayPool({ poolId: pool.id, actor });

    // Assert
    expect(updated).toEqual(pool.toJSON());
  });

  test("should refuse without the plan", async () => {
    // Setup
    const h = setup({ gatewayPool: false });
    const pool = await h.seedPool("old");

    // Action
    const updated = h.poolService.updateGatewayPool({ poolId: pool.id, name: "new", actor });

    // Assert
    await expect(updated).rejects.toThrow(new RuleViolationError({ message: PLAN_MESSAGE }));
  });

  test("should 404 a pool of another org", async () => {
    // Setup
    const h = setup();
    const pool = await h.seedPool("old", OTHER_ORG_ID);

    // Action
    const updated = h.poolService.updateGatewayPool({ poolId: pool.id, name: "new", actor });

    // Assert
    await expect(updated).rejects.toThrow(
      new EntityNotFoundError({ message: `Gateway pool with ID ${pool.id} not found` })
    );
  });
});

describe("GatewayPoolService.deleteGatewayPool", () => {
  test("should delete without a plan check and return the pool as it was", async () => {
    // Setup
    const h = setup({ gatewayPool: false });
    const pool = await h.seedPool();

    // Action
    const deleted = await h.poolService.deleteGatewayPool({ poolId: pool.id, actor });

    // Assert
    expect(deleted).toEqual(pool.toJSON());
    expect(await h.gatewayPoolStore.findById(pool.id)).toBeNull();
    expect(h.events).toEqual(["permission"]);
  });

  test("should refuse without DeleteGatewayPools", async () => {
    // Setup
    const h = setup({ actions: [OrgPermissionGatewayPoolActions.EditGatewayPools] });
    const pool = await h.seedPool();

    // Action
    const deleted = h.poolService.deleteGatewayPool({ poolId: pool.id, actor });

    // Assert
    await expect(deleted).rejects.toThrow(PermissionDeniedError);
  });

  test("should refuse while gateways review Kubernetes tokens through the pool", async () => {
    // Setup
    const h = setup();
    const pool = await h.seedPool("reviewers");
    const gateway = await h.seedGateway("edge-1");
    h.reviewThroughPool({ type: ResourceType.Gateway, id: gateway.id }, pool.id);
    h.reviewThroughPool({ type: ResourceType.Relay, id: "relay-1" }, pool.id);

    // Action
    const deleted = h.poolService.deleteGatewayPool({ poolId: pool.id, actor });

    // Assert
    await expect(deleted).rejects.toThrow(
      new RuleViolationError({
        message:
          "Gateway pool 'reviewers' reviews Kubernetes tokens for 'edge-1', Relay 'relay-1'. Point them at a different reviewer before deleting this pool."
      })
    );
    expect(await h.gatewayPoolStore.findById(pool.id)).not.toBeNull();
  });

  test("should refuse while projects run infrastructure on the pool", async () => {
    // Setup
    const h = setup();
    const pool = await h.seedPool("runners");
    h.usageResources.set(pool.id, { ...emptyPoolResources(), iacProjects: [{ id: "project-1", name: "network" }] });

    // Action
    const deleted = h.poolService.deleteGatewayPool({ poolId: pool.id, actor });

    // Assert
    await expect(deleted).rejects.toThrow(
      new RuleViolationError({
        message:
          "Gateway pool 'runners' runs infrastructure for project(s) 'network'. Choose a different gateway or pool in those projects' Infrastructure Management settings before deleting this pool."
      })
    );
    expect(await h.gatewayPoolStore.findById(pool.id)).not.toBeNull();
  });

  test("should map a consumer's foreign key to the legacy message", async () => {
    // Setup
    const h = setup();
    const pool = await h.seedPool("used");
    h.gatewayPoolStore.referenceFromConsumer(pool.id);

    // Action
    const deleted = h.poolService.deleteGatewayPool({ poolId: pool.id, actor });

    // Assert
    await expect(deleted).rejects.toThrow(
      new RuleViolationError({
        message:
          'Cannot delete pool "used" because it is referenced by one or more consumer configurations. Remove the pool reference from those configs first.'
      })
    );
  });

  test("should 404 a pool of another org", async () => {
    // Setup
    const h = setup();
    const pool = await h.seedPool("pool", OTHER_ORG_ID);

    // Action
    const deleted = h.poolService.deleteGatewayPool({ poolId: pool.id, actor });

    // Assert
    await expect(deleted).rejects.toThrow(
      new EntityNotFoundError({ message: `Gateway pool with ID ${pool.id} not found` })
    );
  });
});

describe("GatewayPoolService.addGatewayToPool", () => {
  test("should add the gateway and name both", async () => {
    // Setup
    const h = setup();
    const pool = await h.seedPool("pool");
    const gateway = await h.seedGateway("gw");

    // Action
    const added = await h.poolService.addGatewayToPool({ poolId: pool.id, gatewayId: gateway.id, actor });

    // Assert
    expect(added).toMatchObject({
      membership: { gatewayPoolId: pool.id, gatewayId: gateway.id },
      poolName: "pool",
      gatewayName: "gw"
    });
    expect(h.events).toEqual(["permission", "plan"]);
  });

  test("should refuse without the plan", async () => {
    // Setup
    const h = setup({ gatewayPool: false });
    const pool = await h.seedPool();
    const gateway = await h.seedGateway();

    // Action
    const added = h.poolService.addGatewayToPool({ poolId: pool.id, gatewayId: gateway.id, actor });

    // Assert
    await expect(added).rejects.toThrow(new RuleViolationError({ message: PLAN_MESSAGE }));
  });

  test("should 404 a gateway of another org", async () => {
    // Setup
    const h = setup();
    const pool = await h.seedPool();
    const gateway = await h.seedGateway("gw", OTHER_ORG_ID);

    // Action
    const added = h.poolService.addGatewayToPool({ poolId: pool.id, gatewayId: gateway.id, actor });

    // Assert
    await expect(added).rejects.toThrow(
      new EntityNotFoundError({ message: `Gateway with ID ${gateway.id} not found` })
    );
  });

  test("should refuse a gateway that is already a member", async () => {
    // Setup
    const h = setup();
    const pool = await h.seedPool();
    const gateway = await h.seedGateway();
    await h.gatewayPoolStore.addMember({ poolId: pool.id, gatewayId: gateway.id });

    // Action
    const added = h.poolService.addGatewayToPool({ poolId: pool.id, gatewayId: gateway.id, actor });

    // Assert
    await expect(added).rejects.toThrow(
      new RuleViolationError({ message: "This gateway is already a member of the pool." })
    );
  });
});

describe("GatewayPoolService.removeGatewayFromPool", () => {
  test("should remove a member without a plan check", async () => {
    // Setup
    const h = setup({ gatewayPool: false });
    const pool = await h.seedPool("pool");
    const gateway = await h.seedGateway("gw");
    await h.gatewayPoolStore.addMember({ poolId: pool.id, gatewayId: gateway.id });

    // Action
    const removed = await h.poolService.removeGatewayFromPool({ poolId: pool.id, gatewayId: gateway.id, actor });

    // Assert
    expect(removed).toMatchObject({ membership: { gatewayId: gateway.id }, poolName: "pool", gatewayName: "gw" });
    expect(h.events).toEqual(["permission"]);
  });

  test("should 404 a gateway that is not a member", async () => {
    // Setup
    const h = setup();
    const pool = await h.seedPool();
    const gateway = await h.seedGateway();

    // Action
    const removed = h.poolService.removeGatewayFromPool({ poolId: pool.id, gatewayId: gateway.id, actor });

    // Assert
    await expect(removed).rejects.toThrow(
      new EntityNotFoundError({ message: "Gateway is not a member of this pool." })
    );
  });
});

describe("GatewayPoolService.getConnectedResources", () => {
  test("should return the pool kinds from the usage reader", async () => {
    // Setup
    const h = setup();
    const pool = await h.seedPool();
    const resources = { ...emptyPoolResources(), appConnections: [{ id: "conn-1" }] } as never;
    h.usageResources.set(pool.id, resources);

    // Action
    const found = await h.poolService.getConnectedResources({ poolId: pool.id, actor });

    // Assert
    expect(found).toEqual(resources);
  });

  test("should 404 a pool of another org", async () => {
    // Setup
    const h = setup();
    const pool = await h.seedPool("pool", OTHER_ORG_ID);

    // Action
    const found = h.poolService.getConnectedResources({ poolId: pool.id, actor });

    // Assert
    await expect(found).rejects.toThrow(
      new EntityNotFoundError({ message: `Gateway pool with ID ${pool.id} not found` })
    );
  });
});

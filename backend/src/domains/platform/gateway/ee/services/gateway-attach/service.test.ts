import { createMongoAbility, MongoAbility } from "@casl/ability";

import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  OrgPermissionGatewayActions,
  OrgPermissionGatewayPoolActions,
  OrgPermissionSubjects,
  TOrganizationSettings,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import { KubernetesTokenReviewMode, TKubernetesProxyResolver } from "@app/domains/platform/resource-auth/ce/module";

import { Gateway } from "../../models/gateway";
import { GatewayPool } from "../../models/gateway-pool";
import { FakeKubernetesGatewayReview } from "../../testing/fake-kubernetes-gateway-review";
import { InMemoryGatewayPoolStore } from "../../testing/in-memory-gateway-pool-store";
import { InMemoryGatewayStore } from "../../testing/in-memory-gateway-store";
import { GatewayAttachService } from "./service";

const ORG_ID = "org-id";
const OTHER_ORG_ID = "other-org-id";

const PLAN_MESSAGE = "Your current plan does not support gateway pools. Please upgrade to an Enterprise plan.";
const REQUIRE_POOLS_MESSAGE =
  "Your organization requires resources to connect through a gateway pool. Select a gateway pool instead of an individual gateway, or ask an organization admin to turn off Require Gateway Pools under Organization Settings > Networking.";

const actor = {
  principal: { type: "user", id: "actor-id" },
  org: { id: ORG_ID, rootOrgId: ORG_ID }
} as unknown as TActorContext;

const ability = (rules: { action: string[]; subject: string }[]) => createMongoAbility<MongoAbility>(rules);

const canAttachAll = ability([
  { action: [OrgPermissionGatewayActions.AttachGateways], subject: OrgPermissionSubjects.Gateway },
  { action: [OrgPermissionGatewayPoolActions.AttachGatewayPools], subject: OrgPermissionSubjects.GatewayPool }
]);

const setup = ({
  rules = canAttachAll,
  gatewayPool = true,
  requireGatewayPools = false
}: { rules?: MongoAbility; gatewayPool?: boolean; requireGatewayPools?: boolean } = {}) => {
  const gatewayStore = new InMemoryGatewayStore();
  const gatewayPoolStore = new InMemoryGatewayPoolStore(gatewayStore);
  const events: string[] = [];

  const permissionCalls: Parameters<TOrgPermissionService["getOrgPermission"]>[0][] = [];
  const orgPermissionService = new FakeOrgPermissionService();
  orgPermissionService.getOrgPermission = async (input) => {
    events.push("permission");
    permissionCalls.push(input);
    return ActorPermission.of({ rules: rules.rules, usesNewPrivilegeSystem: true }) as never;
  };

  const licenseService = new FakeLicenseService().setPlan(ORG_ID, { gatewayPool });
  const getPlan = licenseService.getPlan.bind(licenseService);
  licenseService.getPlan = async (orgId: string) => {
    events.push("plan");
    return getPlan(orgId);
  };

  const settingsReads: string[] = [];
  const organizationsService = new FakeOrganizationsService();
  organizationsService.findOrganizationSettings = async (orgId: string) => {
    settingsReads.push(orgId);
    return orgId === ORG_ID ? ({ id: ORG_ID, requireGatewayPools } as TOrganizationSettings) : null;
  };

  const resolver: TKubernetesProxyResolver = async () => ({
    executor: async () => ({ status: 200, data: {} }) as never,
    target: "the Kubernetes API server via the selected gateway"
  });
  const kubernetesGatewayReview = new FakeKubernetesGatewayReview();
  kubernetesGatewayReview.resolver = resolver;

  const attachService = new GatewayAttachService(
    gatewayStore,
    gatewayPoolStore,
    orgPermissionService,
    licenseService,
    organizationsService,
    kubernetesGatewayReview
  );

  const seedGateway = async (orgId = ORG_ID) => {
    const gateway = Gateway.create({ orgId, name: `gw-${orgId}` });
    await gatewayStore.insert(gateway);
    return gateway.id;
  };
  const seedPool = async (orgId = ORG_ID) => {
    const pool = GatewayPool.create({ orgId, name: `pool-${orgId}` });
    await gatewayPoolStore.insert(pool);
    return pool.id;
  };

  return { attachService, events, permissionCalls, settingsReads, resolver, seedGateway, seedPool };
};

describe("GatewayAttachService.resolveAttachableGatewayFromPool", () => {
  test("should check the plan before the permission", async () => {
    // Setup
    const h = setup({ gatewayPool: false, rules: ability([]) });
    const poolId = await h.seedPool();

    // Action
    const resolved = h.attachService.resolveAttachableGatewayFromPool({ poolId, orgId: ORG_ID, actor });

    // Assert
    await expect(resolved).rejects.toThrow(new RuleViolationError({ message: PLAN_MESSAGE }));
    expect(h.events).toEqual(["plan"]);
  });

  test("should check AttachGatewayPools in the given org", async () => {
    // Setup
    const h = setup({
      rules: ability([{ action: [OrgPermissionGatewayActions.AttachGateways], subject: OrgPermissionSubjects.Gateway }])
    });
    const poolId = await h.seedPool();

    // Action
    const resolved = h.attachService.resolveAttachableGatewayFromPool({ poolId, orgId: ORG_ID, actor });

    // Assert
    await expect(resolved).rejects.toThrow(PermissionDeniedError);
    expect(h.permissionCalls).toEqual([{ actor, orgId: ORG_ID }]);
  });

  test("should refuse a pool of another org", async () => {
    // Setup
    const h = setup();
    const poolId = await h.seedPool(OTHER_ORG_ID);

    // Action
    const resolved = h.attachService.resolveAttachableGatewayFromPool({ poolId, orgId: ORG_ID, actor });

    // Assert
    await expect(resolved).rejects.toThrow(
      new EntityNotFoundError({ message: `Gateway pool with ID ${poolId} not found` })
    );
  });

  test("should accept a pool in the org", async () => {
    // Setup
    const h = setup();
    const poolId = await h.seedPool();

    // Action
    const resolved = h.attachService.resolveAttachableGatewayFromPool({ poolId, orgId: ORG_ID, actor });

    // Assert
    await expect(resolved).resolves.toBeUndefined();
    expect(h.events).toEqual(["plan", "permission"]);
  });
});

describe("GatewayAttachService.assertGatewayBindingInOrg", () => {
  test("should refuse a gateway of another org", async () => {
    // Setup
    const h = setup();
    const gatewayId = await h.seedGateway(OTHER_ORG_ID);

    // Action
    const asserted = h.attachService.assertGatewayBindingInOrg({ gatewayId, orgId: ORG_ID });

    // Assert
    await expect(asserted).rejects.toThrow(
      new EntityNotFoundError({ message: `Gateway with ID '${gatewayId}' not found` })
    );
  });

  test("should refuse a pool of another org", async () => {
    // Setup
    const h = setup();
    const gatewayPoolId = await h.seedPool(OTHER_ORG_ID);

    // Action
    const asserted = h.attachService.assertGatewayBindingInOrg({ gatewayPoolId, orgId: ORG_ID });

    // Assert
    await expect(asserted).rejects.toThrow(
      new EntityNotFoundError({ message: `Gateway pool with ID '${gatewayPoolId}' not found` })
    );
  });

  test("should accept a binding in the org, or none", async () => {
    // Setup
    const h = setup();
    const gatewayId = await h.seedGateway();
    const gatewayPoolId = await h.seedPool();

    // Action
    const asserted = Promise.all([
      h.attachService.assertGatewayBindingInOrg({ gatewayId, gatewayPoolId, orgId: ORG_ID }),
      h.attachService.assertGatewayBindingInOrg({ gatewayId: null, gatewayPoolId: null, orgId: ORG_ID })
    ]);

    // Assert
    await expect(asserted).resolves.toBeDefined();
  });
});

describe("GatewayAttachService.assertIndividualGatewayAllowed", () => {
  test("should refuse a new individual gateway when the org requires pools", async () => {
    // Setup
    const h = setup({ requireGatewayPools: true });

    // Action
    const asserted = h.attachService.assertIndividualGatewayAllowed({ orgId: ORG_ID, gatewayId: "gw-new" });

    // Assert
    await expect(asserted).rejects.toThrow(new RuleViolationError({ message: REQUIRE_POOLS_MESSAGE }));
  });

  test("should name what the gateway was inherited from", async () => {
    // Setup
    const h = setup({ requireGatewayPools: true });

    // Action
    const asserted = h.attachService.assertIndividualGatewayAllowed({
      orgId: ORG_ID,
      gatewayId: "gw-new",
      inheritedFrom: "Template 'prod'"
    });

    // Assert
    await expect(asserted).rejects.toThrow(
      new RuleViolationError({
        message:
          "Template 'prod' uses an individual gateway, but your organization requires resources to connect through a gateway pool. Update it to use a gateway pool, or ask an organization admin to turn off Require Gateway Pools under Organization Settings > Networking."
      })
    );
  });

  test("should keep an unchanged gateway without reading the org", async () => {
    // Setup
    const h = setup({ requireGatewayPools: true });

    // Action
    await h.attachService.assertIndividualGatewayAllowed({
      orgId: ORG_ID,
      gatewayId: "gw-1",
      previousGatewayId: "gw-1"
    });
    await h.attachService.assertIndividualGatewayAllowed({ orgId: ORG_ID, gatewayId: null });

    // Assert
    expect(h.settingsReads).toEqual([]);
  });

  test("should allow an individual gateway when the org does not require pools or is unknown", async () => {
    // Setup
    const h = setup({ requireGatewayPools: false });

    // Action
    const asserted = Promise.all([
      h.attachService.assertIndividualGatewayAllowed({ orgId: ORG_ID, gatewayId: "gw-new" }),
      h.attachService.assertIndividualGatewayAllowed({ orgId: OTHER_ORG_ID, gatewayId: "gw-new" })
    ]);

    // Assert
    await expect(asserted).resolves.toBeDefined();
  });
});

describe("GatewayAttachService.assertKubernetesProxyAttachable", () => {
  test("should do nothing when no gateway or pool is set", async () => {
    // Setup
    const h = setup({ rules: ability([]) });

    // Action
    await h.attachService.assertKubernetesProxyAttachable({ actor, proxy: {} });

    // Assert
    expect(h.events).toEqual([]);
  });

  test("should require AttachGateways for a gateway", async () => {
    // Setup
    const h = setup({
      rules: ability([
        { action: [OrgPermissionGatewayPoolActions.AttachGatewayPools], subject: OrgPermissionSubjects.GatewayPool }
      ])
    });

    // Action
    const asserted = h.attachService.assertKubernetesProxyAttachable({ actor, proxy: { gatewayV2Id: "gw-1" } });

    // Assert
    await expect(asserted).rejects.toThrow(PermissionDeniedError);
    expect(h.permissionCalls).toEqual([{ actor }]);
  });

  test("should apply the pool requirement to a new reviewing gateway in api mode", async () => {
    // Setup
    const h = setup({ requireGatewayPools: true });

    // Action
    const asserted = h.attachService.assertKubernetesProxyAttachable({
      actor,
      proxy: { gatewayV2Id: "gw-new", tokenReviewMode: KubernetesTokenReviewMode.Api }
    });

    // Assert
    await expect(asserted).rejects.toThrow(new RuleViolationError({ message: REQUIRE_POOLS_MESSAGE }));
  });

  test("should keep the previous gateway under the pool requirement", async () => {
    // Setup
    const h = setup({ requireGatewayPools: true });

    // Action
    const asserted = h.attachService.assertKubernetesProxyAttachable({
      actor,
      proxy: { gatewayV2Id: "gw-1" },
      previousGatewayV2Id: "gw-1"
    });

    // Assert
    await expect(asserted).resolves.toBeUndefined();
  });

  test("should exempt gateway review mode from the pool requirement", async () => {
    // Setup
    const h = setup({ requireGatewayPools: true });

    // Action
    const asserted = h.attachService.assertKubernetesProxyAttachable({
      actor,
      proxy: { gatewayV2Id: "gw-new", tokenReviewMode: KubernetesTokenReviewMode.Gateway }
    });

    // Assert
    await expect(asserted).resolves.toBeUndefined();
    expect(h.settingsReads).toEqual([]);
  });

  test("should require AttachGatewayPools for a pool, even with AttachGateways", async () => {
    // Setup
    const h = setup({
      rules: ability([{ action: [OrgPermissionGatewayActions.AttachGateways], subject: OrgPermissionSubjects.Gateway }])
    });

    // Action
    const asserted = h.attachService.assertKubernetesProxyAttachable({ actor, proxy: { gatewayPoolId: "pool-1" } });

    // Assert
    await expect(asserted).rejects.toThrow(PermissionDeniedError);
    expect(h.events).toEqual(["permission"]);
  });

  test("should check the plan after the pool permission", async () => {
    // Setup
    const h = setup({ gatewayPool: false });

    // Action
    const asserted = h.attachService.assertKubernetesProxyAttachable({ actor, proxy: { gatewayPoolId: "pool-1" } });

    // Assert
    await expect(asserted).rejects.toThrow(new RuleViolationError({ message: PLAN_MESSAGE }));
    expect(h.events).toEqual(["permission", "plan"]);
  });
});

describe("GatewayAttachService.buildKubernetesProxyResolver", () => {
  test("should hand out the Kubernetes gateway review resolver", () => {
    // Setup
    const h = setup();

    // Action
    const resolver = h.attachService.buildKubernetesProxyResolver();

    // Assert
    expect(resolver).toBe(h.resolver);
  });
});

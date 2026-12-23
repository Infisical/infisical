import { randomUUID } from "node:crypto";

import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";

import { Gateway } from "../../models/gateway";
import { GatewayPool } from "../../models/gateway-pool";
import { Relay } from "../../models/relay";
import { buildInMemoryGatewayStores } from "../../testing/in-memory-gateway-stores";
import { GatewayReadService } from "./service";

const setup = () => {
  const memory = buildInMemoryGatewayStores();
  const gatewayReadService = new GatewayReadService(memory.gatewayStore, memory.gatewayPoolStore, memory.relayStore);
  const addGateway = async (orgId: string, name = `gw-${randomUUID()}`) => {
    const gateway = Gateway.create({ orgId, name });
    await memory.gatewayStore.insert(gateway);
    return gateway;
  };
  return { ...memory, gatewayReadService, addGateway };
};

describe("GatewayReadService.findGatewayById", () => {
  test("should return the gateway's record", async () => {
    // Setup
    const { gatewayReadService, addGateway } = setup();
    const gateway = await addGateway(randomUUID(), "edge");

    // Action
    const found = await gatewayReadService.findGatewayById({ gatewayId: gateway.id });

    // Assert
    expect(found).toEqual(gateway.toJSON());
  });

  test("should return null for another org's gateway when an org is given", async () => {
    // Setup
    const { gatewayReadService, addGateway } = setup();
    const gateway = await addGateway(randomUUID());

    // Action
    const found = await gatewayReadService.findGatewayById({ gatewayId: gateway.id, orgId: randomUUID() });

    // Assert
    expect(found).toBeNull();
  });
});

describe("GatewayReadService.getGatewayById", () => {
  test("should return the gateway with its org's name", async () => {
    // Setup
    const { gatewayReadService, addGateway, gatewayStore } = setup();
    const orgId = randomUUID();
    gatewayStore.seedOrganization(orgId, "acme");
    const gateway = await addGateway(orgId);

    // Action
    const found = await gatewayReadService.getGatewayById(gateway.id);

    // Assert
    expect(found).toEqual({ ...gateway.toJSON(), orgName: "acme" });
  });

  test("should refuse a missing gateway with the legacy message", async () => {
    // Setup
    const { gatewayReadService } = setup();
    const gatewayId = randomUUID();

    // Action
    const result = gatewayReadService.getGatewayById(gatewayId);

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: `Gateway ${gatewayId} not found` }));
  });
});

describe("GatewayReadService.listGatewaysByIds", () => {
  test("should drop unknown ids and other orgs' gateways", async () => {
    // Setup
    const { gatewayReadService, addGateway } = setup();
    const orgId = randomUUID();
    const mine = await addGateway(orgId);
    const theirs = await addGateway(randomUUID());

    // Action
    const listed = await gatewayReadService.listGatewaysByIds({
      orgId,
      gatewayIds: [mine.id, theirs.id, randomUUID()]
    });

    // Assert
    expect(listed.map((gateway) => gateway.id)).toEqual([mine.id]);
  });
});

describe("GatewayReadService.listGatewayNamesForAlert", () => {
  test("should name only the org's gateways", async () => {
    // Setup
    const { gatewayReadService, addGateway } = setup();
    const orgId = randomUUID();
    const mine = await addGateway(orgId, "edge");
    const theirs = await addGateway(randomUUID());

    // Action
    const names = await gatewayReadService.listGatewayNamesForAlert({ orgId, gatewayIds: [mine.id, theirs.id] });

    // Assert
    expect(names).toEqual([{ id: mine.id, name: "edge" }]);
  });
});

describe("GatewayReadService.findPoolById", () => {
  test("should return null for another org's pool when an org is given", async () => {
    // Setup
    const { gatewayReadService, gatewayPoolStore } = setup();
    const pool = GatewayPool.create({ orgId: randomUUID(), name: "pool" });
    await gatewayPoolStore.insert(pool);

    // Action
    const [found, scoped] = await Promise.all([
      gatewayReadService.findPoolById({ poolId: pool.id }),
      gatewayReadService.findPoolById({ poolId: pool.id, orgId: randomUUID() })
    ]);

    // Assert
    expect(found).toEqual(pool.toJSON());
    expect(scoped).toBeNull();
  });
});

describe("GatewayReadService.findGatewayForToken", () => {
  test("should return the gateway's org and current token version", async () => {
    // Setup
    const { gatewayReadService, gatewayStore, addGateway } = setup();
    const gateway = await addGateway(randomUUID(), "edge");
    await gatewayStore.bumpTokenVersion(gateway.id);

    // Action
    const found = await gatewayReadService.findGatewayForToken(gateway.id);

    // Assert
    expect(found).toEqual({ id: gateway.id, orgId: gateway.orgId, tokenVersion: 1 });
  });

  test("should return null for a gateway that is gone", async () => {
    // Setup
    const { gatewayReadService } = setup();

    // Action
    const found = await gatewayReadService.findGatewayForToken(randomUUID());

    // Assert
    expect(found).toBeNull();
  });
});

describe("GatewayReadService.findRelayForToken", () => {
  test("should return an instance relay with a null org", async () => {
    // Setup
    const { gatewayReadService, relayStore } = setup();
    const relay = Relay.create({ name: "shared", host: "relay.test", orgId: null });
    await relayStore.insert(relay);

    // Action
    const found = await gatewayReadService.findRelayForToken(relay.id);

    // Assert
    expect(found).toEqual({ id: relay.id, orgId: null, tokenVersion: 0 });
  });

  test("should return null for a relay that is gone", async () => {
    // Setup
    const { gatewayReadService } = setup();

    // Action
    const found = await gatewayReadService.findRelayForToken(randomUUID());

    // Assert
    expect(found).toBeNull();
  });
});

describe("GatewayReadService.getUsageByRootOrg", () => {
  test("should roll sub-orgs up and report the oldest and newest CLI release", async () => {
    // Setup
    const { gatewayReadService, gatewayStore } = setup();
    const rootOrgId = randomUUID();
    const subOrgId = randomUUID();
    gatewayStore.seedOrganization(rootOrgId, "root");
    gatewayStore.seedOrganization(subOrgId, "sub", rootOrgId);
    const reportedAt = new Date();
    const addReporting = async (orgId: string, cliVersion: string | null) => {
      const gateway = Gateway.create({ orgId, name: `gw-${randomUUID()}` });
      await gatewayStore.insert(Gateway.restore({ ...gateway.toJSON(), cliVersion, cliVersionReportedAt: reportedAt }));
    };
    await addReporting(rootOrgId, "0.43.131");
    await addReporting(subOrgId, "0.43.9");
    await addReporting(subOrgId, "devel");
    await addReporting(rootOrgId, null);

    // Action
    const usage = await gatewayReadService.getUsageByRootOrg();

    // Assert
    expect(usage).toEqual([
      expect.objectContaining({
        rootOrgId,
        gateways: 4,
        gatewaysWithUnreportedCliVersion: 1,
        gatewaysWithUnknownCliVersion: 0,
        oldestCliVersion: "0.43.9",
        newestCliVersion: "0.43.131"
      })
    ]);
  });
});

describe("GatewayReadService reads where the caller asks", () => {
  test("should pass readFrom to every gateway and pool lookup", async () => {
    // Setup
    const { gatewayReadService, gatewayStore, gatewayPoolStore } = setup();
    const lookups = [
      vi.spyOn(gatewayStore, "findById"),
      vi.spyOn(gatewayStore, "findInOrg"),
      vi.spyOn(gatewayPoolStore, "findById"),
      vi.spyOn(gatewayPoolStore, "findInOrg")
    ];
    const [id, orgId] = [randomUUID(), randomUUID()];
    const options = { readFrom: ReadFrom.Primary };

    // Action
    await gatewayReadService.findGatewayById({ gatewayId: id }, options);
    await gatewayReadService.findGatewayById({ gatewayId: id, orgId }, options);
    await gatewayReadService.findPoolById({ poolId: id }, options);
    await gatewayReadService.findPoolById({ poolId: id, orgId }, options);

    // Assert
    lookups.forEach((lookup) => expect(lookup).toHaveBeenCalledExactlyOnceWith(expect.anything(), options));
  });
});

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { GatewayTransportError } from "@app/lib/errors";
import { markAttemptTransportFailure, markAttemptTunnelEstablished } from "@app/lib/gateway-v2/gateway-attempt-context";
import { TGatewayScore } from "@app/lib/gateway-v2/gateway-load-tracker";
import { TGatewayV2ConnectionDetails } from "@app/lib/gateway-v2/types";

import { TGatewayConnectionService, TGetPlatformConnectionDetailsInput } from "../../../ce/services/dependencies";
import { Gateway } from "../../models/gateway";
import { GatewayPool } from "../../models/gateway-pool";
import { InMemoryGatewayPoolStore } from "../../testing/in-memory-gateway-pool-store";
import { InMemoryGatewayStore } from "../../testing/in-memory-gateway-store";
import { TGatewayLoadTracker } from "../dependencies";
import { GatewayRoutingService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const ORG_ID = "org-id";

const fakeTracker = () => {
  const tracker = {
    recordReportedLoad: vi.fn().mockResolvedValue(undefined),
    reserve: vi.fn().mockResolvedValue(undefined),
    claimLeastLoaded: vi.fn(async (candidates: { id: string }[]) => candidates[0]?.id),
    getScores: vi.fn(),
    getSuspect: vi.fn().mockResolvedValue(new Set<string>())
  };
  return tracker;
};

const reportedScores = (ids: string[]) =>
  new Map<string, TGatewayScore>(ids.map((id) => [id, { base: 0, reported: true }]));

const setup = ({
  members = ["gw-a", "gw-b", "gw-c"],
  withTracker = true
}: { members?: string[]; withTracker?: boolean } = {}) => {
  const gatewayStore = new InMemoryGatewayStore();
  const gatewayPoolStore = new InMemoryGatewayPoolStore(gatewayStore);
  const tracker = fakeTracker();
  const connectionCalls: TGetPlatformConnectionDetailsInput[] = [];
  const connectionService: TGatewayConnectionService = {
    getPlatformConnectionDetailsByGatewayId: async (input: TGetPlatformConnectionDetailsInput) => {
      connectionCalls.push(input);
      return { gatewayId: input.gatewayId } as unknown as TGatewayV2ConnectionDetails;
    },
    getPAMConnectionDetails: async () => {
      throw new Error("not used by GatewayRoutingService");
    }
  };
  const routingService = new GatewayRoutingService(gatewayPoolStore, connectionService, () =>
    withTracker ? (tracker as unknown as TGatewayLoadTracker) : undefined
  );

  const pool = GatewayPool.create({ orgId: ORG_ID, name: "pool" });
  const idsByName = new Map<string, string>();

  const addMember = async (
    name: string,
    { healthy = true, capabilities }: { healthy?: boolean; capabilities?: unknown } = {}
  ) => {
    const gateway = Gateway.create({ orgId: ORG_ID, name, directAddress: "10.0.0.1:8443" });
    await gatewayStore.insert(gateway);
    if (healthy) await gatewayStore.recordProbe(gateway.id, { transport: "direct", at: new Date(), heartbeatTTL: 300 });
    if (capabilities !== undefined) {
      await gatewayStore.saveAgentReport(gateway.id, { capabilities, cliVersion: null, cliVersionReportedAt: null });
    }
    await gatewayPoolStore.addMember({ poolId: pool.id, gatewayId: gateway.id });
    idsByName.set(name, gateway.id);
    return gateway.id;
  };

  const ready = (async () => {
    await gatewayPoolStore.insert(pool);
    for (const name of members) {
      // eslint-disable-next-line no-await-in-loop
      await addMember(name);
    }
    tracker.getScores.mockResolvedValue(reportedScores([...idsByName.values()]));
  })();

  const nameOf = (id: string) => [...idsByName.entries()].find(([, value]) => value === id)?.[0];
  const idOf = (name: string) => idsByName.get(name) as string;

  return { ready, routingService, tracker, pool, addMember, nameOf, idOf, connectionCalls, gatewayPoolStore };
};

const selectMany = async (select: () => Promise<{ id: string }>, times: number) => {
  const picked: string[] = [];
  for (let i = 0; i < times; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    picked.push((await select()).id);
  }
  return picked;
};

describe("GatewayRoutingService.selectGatewayFromPool", () => {
  test("should use the atomic claim and not reserve again", async () => {
    // Setup
    const h = setup();
    await h.ready;
    h.tracker.claimLeastLoaded.mockResolvedValue(h.idOf("gw-c"));

    // Action
    const picked = await selectMany(() => h.routingService.selectGatewayFromPool({ poolId: h.pool.id }), 20);

    // Assert
    expect(new Set(picked.map(h.nameOf))).toEqual(new Set(["gw-c"]));
    expect(h.tracker.claimLeastLoaded).toHaveBeenCalled();
    expect(h.tracker.reserve).not.toHaveBeenCalled();
  });

  test("should pick at random and reserve when a member is too old to report", async () => {
    // Setup
    const h = setup();
    await h.ready;
    h.tracker.getScores.mockResolvedValue(
      new Map<string, TGatewayScore>([
        [h.idOf("gw-a"), { base: 0, reported: true }],
        [h.idOf("gw-b"), { base: 0, reported: false }],
        [h.idOf("gw-c"), { base: 0, reported: true }]
      ])
    );

    // Action
    const picked = await selectMany(() => h.routingService.selectGatewayFromPool({ poolId: h.pool.id }), 300);

    // Assert
    expect(new Set(picked.map(h.nameOf))).toEqual(new Set(["gw-a", "gw-b", "gw-c"]));
    expect(h.tracker.claimLeastLoaded).not.toHaveBeenCalled();
    expect(h.tracker.reserve).toHaveBeenCalledTimes(300);
  });

  test("should fall back to random selection when the load reads fail", async () => {
    // Setup
    const h = setup();
    await h.ready;
    h.tracker.getScores.mockRejectedValue(new Error("ECONNREFUSED"));

    // Action
    const picked = await selectMany(() => h.routingService.selectGatewayFromPool({ poolId: h.pool.id }), 300);

    // Assert
    expect(new Set(picked.map(h.nameOf))).toEqual(new Set(["gw-a", "gw-b", "gw-c"]));
  });

  test("should still select when the suspect lookup fails", async () => {
    // Setup
    const h = setup();
    await h.ready;
    h.tracker.getSuspect.mockRejectedValue(new Error("ECONNREFUSED"));

    // Action
    const selected = h.routingService.selectGatewayFromPool({ poolId: h.pool.id });

    // Assert
    await expect(selected).resolves.toBeDefined();
  });

  test("should still select when the reservation write fails", async () => {
    // Setup
    const h = setup();
    await h.ready;
    h.tracker.getScores.mockResolvedValue(new Map());
    h.tracker.reserve.mockRejectedValue(new Error("ECONNREFUSED"));

    // Action
    const selected = h.routingService.selectGatewayFromPool({ poolId: h.pool.id });

    // Assert
    await expect(selected).resolves.toBeDefined();
  });

  test("should select at random when there is no load tracker", async () => {
    // Setup
    const h = setup({ withTracker: false });
    await h.ready;

    // Action
    const picked = await selectMany(() => h.routingService.selectGatewayFromPool({ poolId: h.pool.id }), 300);

    // Assert
    expect(new Set(picked.map(h.nameOf))).toEqual(new Set(["gw-a", "gw-b", "gw-c"]));
  });

  test("should skip a suspect member but still route when every member is suspect", async () => {
    // Setup
    const h = setup();
    await h.ready;
    h.tracker.claimLeastLoaded.mockImplementation(
      async (candidates: { id: string }[]) => candidates[Math.floor(Math.random() * candidates.length)]?.id
    );
    h.tracker.getSuspect.mockResolvedValue(new Set([h.idOf("gw-a")]));

    // Action
    const picked = await selectMany(() => h.routingService.selectGatewayFromPool({ poolId: h.pool.id }), 200);
    h.tracker.getSuspect.mockResolvedValue(new Set([h.idOf("gw-a"), h.idOf("gw-b"), h.idOf("gw-c")]));
    const allSuspect = h.routingService.selectGatewayFromPool({ poolId: h.pool.id });

    // Assert
    expect(new Set(picked.map(h.nameOf))).toEqual(new Set(["gw-b", "gw-c"]));
    await expect(allSuspect).resolves.toBeDefined();
  });

  test("should keep the suspect filter when the load path fails", async () => {
    // Setup
    const h = setup();
    await h.ready;
    h.tracker.getSuspect.mockResolvedValue(new Set([h.idOf("gw-a")]));
    h.tracker.claimLeastLoaded.mockRejectedValue(new Error("EVAL failed"));

    // Action
    const picked = await selectMany(() => h.routingService.selectGatewayFromPool({ poolId: h.pool.id }), 200);

    // Assert
    expect(new Set(picked.map(h.nameOf))).toEqual(new Set(["gw-b", "gw-c"]));
  });

  test("should not select an unhealthy member", async () => {
    // Setup
    const h = setup({ members: ["gw-a"] });
    await h.ready;
    await h.addMember("gw-down", { healthy: false });

    // Action
    const picked = await selectMany(() => h.routingService.selectGatewayFromPool({ poolId: h.pool.id }), 50);

    // Assert
    expect(new Set(picked.map(h.nameOf))).toEqual(new Set(["gw-a"]));
  });

  test("should apply the filter before anything else", async () => {
    // Setup
    const h = setup({ members: ["gw-a"] });
    await h.ready;
    await h.addMember("gw-hsm", { capabilities: { pkcs11: true } });

    // Action
    const picked = await selectMany(
      () =>
        h.routingService.selectGatewayFromPool({
          poolId: h.pool.id,
          filter: (gateway) => (gateway.capabilities as { pkcs11?: boolean } | null)?.pkcs11 === true
        }),
      50
    );

    // Assert
    expect(new Set(picked.map(h.nameOf))).toEqual(new Set(["gw-hsm"]));
  });

  test("should report the caller's message when the filter excludes every member", async () => {
    // Setup
    const h = setup({ members: ["gw-a"] });
    await h.ready;

    // Action
    const selected = h.routingService.selectGatewayFromPool({
      poolId: h.pool.id,
      filter: () => false,
      unavailableMessage: "No HSM-capable gateway available in the pool."
    });

    // Assert
    await expect(selected).rejects.toThrow(
      new RuleViolationError({ message: "No HSM-capable gateway available in the pool." })
    );
  });

  test("should refuse a pool with no healthy member", async () => {
    // Setup
    const h = setup({ members: [] });
    await h.ready;

    // Action
    const selected = h.routingService.selectGatewayFromPool({ poolId: h.pool.id });

    // Assert
    await expect(selected).rejects.toThrow(RuleViolationError);
    await expect(selected).rejects.toThrow("Gateway pool has no healthy gateways.");
  });

  test("should 404 an unknown pool rather than blame gateway health", async () => {
    // Setup
    const h = setup();
    await h.ready;
    const poolId = "11111111-1111-4111-8111-111111111111";

    // Action
    const selected = h.routingService.selectGatewayFromPool({ poolId });

    // Assert
    await expect(selected).rejects.toThrow(EntityNotFoundError);
    await expect(selected).rejects.toThrow(`Gateway pool with ID '${poolId}' not found`);
  });
});

describe("GatewayRoutingService.runWithPoolFailover", () => {
  test("should return the result and the member it ran on", async () => {
    // Setup
    const h = setup();
    await h.ready;

    // Action
    const out = await h.routingService.runWithPoolFailover({ poolId: h.pool.id }, async () => "done");

    // Assert
    expect(out.result).toBe("done");
    expect(["gw-a", "gw-b", "gw-c"]).toContain(h.nameOf(out.gatewayId));
  });

  test("should retry on another member after a transport error", async () => {
    // Setup
    const h = setup();
    await h.ready;
    const seen: string[] = [];

    // Action
    const out = await h.routingService.runWithPoolFailover({ poolId: h.pool.id }, async (gatewayId) => {
      seen.push(gatewayId);
      if (seen.length === 1) throw new GatewayTransportError({ message: "relay unreachable", gatewayId });
      return "recovered";
    });

    // Assert
    expect(out.result).toBe("recovered");
    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toBe(seen[1]);
  });

  test("should retry when the attempt flagged a transport failure under a rewrapped error", async () => {
    // Setup
    const h = setup();
    await h.ready;
    const seen: string[] = [];

    // Action
    const out = await h.routingService.runWithPoolFailover({ poolId: h.pool.id }, async (gatewayId) => {
      seen.push(gatewayId);
      if (seen.length === 1) {
        markAttemptTransportFailure();
        throw new RuleViolationError({ message: "Failed to connect: provider rewrapped" });
      }
      return "recovered";
    });

    // Assert
    expect(out.result).toBe("recovered");
    expect(seen).toHaveLength(2);
  });

  test("should never retry a failure raised after the target was reached", async () => {
    // Setup
    const h = setup();
    await h.ready;
    const seen: string[] = [];

    // Action
    const run = h.routingService.runWithPoolFailover({ poolId: h.pool.id }, async (gatewayId) => {
      seen.push(gatewayId);
      throw new RuleViolationError({ message: "password authentication failed" });
    });

    // Assert
    await expect(run).rejects.toThrow("password authentication failed");
    expect(seen).toHaveLength(1);
  });

  test("should not retry a transport error once a tunnel was established", async () => {
    // Setup
    const h = setup();
    await h.ready;
    const seen: string[] = [];

    // Action
    const run = h.routingService.runWithPoolFailover({ poolId: h.pool.id }, async (gatewayId) => {
      seen.push(gatewayId);
      markAttemptTunnelEstablished();
      throw new GatewayTransportError({ message: "relay unreachable", gatewayId });
    });

    // Assert
    await expect(run).rejects.toThrow("relay unreachable");
    expect(seen).toHaveLength(1);
  });

  test("should stop at the attempt cap instead of walking the whole pool", async () => {
    // Setup
    const h = setup();
    await h.ready;
    const seen: string[] = [];

    // Action
    const run = h.routingService.runWithPoolFailover({ poolId: h.pool.id }, async (gatewayId) => {
      seen.push(gatewayId);
      throw new GatewayTransportError({ message: "relay unreachable", gatewayId });
    });

    // Assert
    await expect(run).rejects.toThrow("relay unreachable");
    expect(seen).toHaveLength(2);
  });

  test("should surface the transport failure, not a selection error, once members run out", async () => {
    // Setup
    const h = setup({ members: ["only-one"] });
    await h.ready;

    // Action
    const run = h.routingService.runWithPoolFailover({ poolId: h.pool.id }, async (gatewayId) => {
      throw new GatewayTransportError({ message: "relay unreachable", gatewayId });
    });

    // Assert
    await expect(run).rejects.toThrow(GatewayTransportError);
  });

  test("should run directly with no selection when a specific gateway is configured", async () => {
    // Setup
    const h = setup();
    await h.ready;

    // Action
    const out = await h.routingService.runWithPoolFailover({ gatewayId: "pinned" }, async (gatewayId) => gatewayId);

    // Assert
    expect(out).toEqual({ result: "pinned", gatewayId: "pinned" });
    expect(h.tracker.reserve).not.toHaveBeenCalled();
    expect(h.tracker.claimLeastLoaded).not.toHaveBeenCalled();
  });

  test("should refuse when neither a gateway nor a pool is configured", async () => {
    // Setup
    const h = setup();
    await h.ready;

    // Action
    const run = h.routingService.runWithPoolFailover({}, async () => "x");

    // Assert
    await expect(run).rejects.toThrow(new RuleViolationError({ message: "No gateway or gateway pool is configured." }));
  });
});

describe("GatewayRoutingService.resolveEffectiveGatewayId", () => {
  test("should return the gateway as is, a pool member, or null", async () => {
    // Setup
    const h = setup({ members: ["gw-a"] });
    await h.ready;

    // Action
    const [direct, fromPool, none] = await Promise.all([
      h.routingService.resolveEffectiveGatewayId({ gatewayId: "pinned", gatewayPoolId: h.pool.id }),
      h.routingService.resolveEffectiveGatewayId({ gatewayPoolId: h.pool.id }),
      h.routingService.resolveEffectiveGatewayId({})
    ]);

    // Assert
    expect(direct).toBe("pinned");
    expect(fromPool).toBe(h.idOf("gw-a"));
    expect(none).toBeNull();
  });
});

describe("GatewayRoutingService.getPlatformConnectionDetailsByPoolId", () => {
  test("should ask for connection details through the selected member", async () => {
    // Setup
    const h = setup({ members: ["gw-a"] });
    await h.ready;

    // Action
    await h.routingService.getPlatformConnectionDetailsByPoolId({
      poolId: h.pool.id,
      targetHost: "db.internal",
      targetPort: 5432
    });

    // Assert
    expect(h.connectionCalls).toEqual([{ gatewayId: h.idOf("gw-a"), targetHost: "db.internal", targetPort: 5432 }]);
  });
});

describe("GatewayRoutingService.listHealthyGateways", () => {
  test("should list only reachable members", async () => {
    // Setup
    const h = setup({ members: ["gw-a"] });
    await h.ready;
    await h.addMember("gw-down", { healthy: false });

    // Action
    const healthy = await h.routingService.listHealthyGateways(h.pool.id);

    // Assert
    expect(healthy.map((gateway) => gateway.name)).toEqual(["gw-a"]);
  });
});

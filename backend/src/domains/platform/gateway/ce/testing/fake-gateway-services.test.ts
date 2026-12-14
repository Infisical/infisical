import { TActorContext } from "@app/domains/lib/actor-context";
import { GatewayTransportError } from "@app/lib/errors";

import { FakeGatewayAttachService } from "./fake-gateway-attach-service";
import { FakeGatewayRoutingService } from "./fake-gateway-routing-service";

const actor = { org: { id: "org-1" } } as unknown as TActorContext;

describe("FakeGatewayRoutingService", () => {
  test("should fail over to the next member on a transport error", async () => {
    // Setup
    const routing = new FakeGatewayRoutingService().setPool("pool-1", [{ id: "gw-a" }, { id: "gw-b" }]);

    // Action
    const out = await routing.runWithPoolFailover({ poolId: "pool-1" }, async (gatewayId) => {
      if (gatewayId === "gw-a") throw new GatewayTransportError({ message: "unreachable", gatewayId });
      return "ok";
    });

    // Assert
    expect(out).toEqual({ result: "ok", gatewayId: "gw-b" });
    expect(routing.attempts).toEqual(["gw-a", "gw-b"]);
  });

  test("should not retry any other error", async () => {
    // Setup
    const routing = new FakeGatewayRoutingService().setPool("pool-1", [{ id: "gw-a" }, { id: "gw-b" }]);

    // Action
    const run = routing.runWithPoolFailover({ poolId: "pool-1" }, async () => {
      throw new Error("reached the target");
    });

    // Assert
    await expect(run).rejects.toThrow("reached the target");
    expect(routing.attempts).toEqual(["gw-a"]);
  });
});

describe("FakeGatewayAttachService", () => {
  test("should refuse an off-org pool and record the call", async () => {
    // Setup
    const attach = new FakeGatewayAttachService();
    attach.pools.set("pool-1", "org-2");

    // Action
    const resolved = attach.resolveAttachableGatewayFromPool({ poolId: "pool-1", orgId: "org-1", actor });

    // Assert
    await expect(resolved).rejects.toThrow("Gateway pool with ID pool-1 not found");
    expect(attach.calls.map(({ method }) => method)).toEqual(["resolveAttachableGatewayFromPool"]);
  });

  test("should exempt gateway review mode from the pool requirement", async () => {
    // Setup
    const attach = new FakeGatewayAttachService();
    attach.orgsRequiringPools.add("org-1");

    // Action
    const [reviewMode, apiMode] = await Promise.allSettled([
      attach.assertKubernetesProxyAttachable({ actor, proxy: { gatewayV2Id: "gw-1", tokenReviewMode: "gateway" } }),
      attach.assertKubernetesProxyAttachable({ actor, proxy: { gatewayV2Id: "gw-1", tokenReviewMode: "api" } })
    ]);

    // Assert
    expect(reviewMode.status).toBe("fulfilled");
    expect(apiMode.status).toBe("rejected");
  });
});

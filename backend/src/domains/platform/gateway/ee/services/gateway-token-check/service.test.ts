import { randomUUID } from "node:crypto";

import { Gateway } from "../../models/gateway";
import { Relay } from "../../models/relay";
import { InMemoryGatewayStore } from "../../testing/in-memory-gateway-store";
import { InMemoryRelayStore } from "../../testing/in-memory-relay-store";
import { GatewayTokenCheckService } from "./service";

const setup = () => {
  const gatewayStore = new InMemoryGatewayStore();
  const relayStore = new InMemoryRelayStore();
  return { gatewayStore, relayStore, service: new GatewayTokenCheckService(gatewayStore, relayStore) };
};

describe("GatewayTokenCheckService.findGatewayForToken", () => {
  test("should return the gateway's org and current token version", async () => {
    // Setup
    const h = setup();
    const gateway = Gateway.create({ orgId: randomUUID(), name: "edge" });
    await h.gatewayStore.insert(gateway);
    await h.gatewayStore.bumpTokenVersion(gateway.id);

    // Action
    const found = await h.service.findGatewayForToken(gateway.id);

    // Assert
    expect(found).toEqual({ id: gateway.id, orgId: gateway.orgId, tokenVersion: 1 });
  });

  test("should return null for a gateway that is gone", async () => {
    // Setup
    const h = setup();

    // Action
    const found = await h.service.findGatewayForToken(randomUUID());

    // Assert
    expect(found).toBeNull();
  });
});

describe("GatewayTokenCheckService.findRelayForToken", () => {
  test("should return an instance relay with a null org", async () => {
    // Setup
    const h = setup();
    const relay = Relay.create({ name: "shared", host: "relay.test", orgId: null });
    await h.relayStore.insert(relay);

    // Action
    const found = await h.service.findRelayForToken(relay.id);

    // Assert
    expect(found).toEqual({ id: relay.id, orgId: null, tokenVersion: 0 });
  });

  test("should return null for a relay that is gone", async () => {
    // Setup
    const h = setup();

    // Action
    const found = await h.service.findRelayForToken(randomUUID());

    // Assert
    expect(found).toBeNull();
  });
});

describe("GatewayTokenCheckService.countReachableGateways", () => {
  test("should count only the gateways reachable now", async () => {
    // Setup
    const h = setup();
    const orgId = randomUUID();
    const up = Gateway.create({ orgId, name: "up" });
    const down = Gateway.create({ orgId, name: "down" });
    await h.gatewayStore.insert(up);
    await h.gatewayStore.insert(down);
    await h.gatewayStore.writeTransports({
      id: up.id,
      tokenVersion: 0,
      transports: { relayId: null, directAddress: "gw.internal:8443", heartbeat: null, directHeartbeat: null }
    });
    await h.gatewayStore.recordProbe(up.id, { transport: "direct", at: new Date(), heartbeatTTL: 180 });

    // Action
    const count = await h.service.countReachableGateways();

    // Assert
    expect(count).toBe(1);
  });
});

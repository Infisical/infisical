import { poolStoreConnection, ReadFrom } from "@app/domains/lib/data-access";
import { randomId, setupIntegration } from "@app/domains/lib/testing/integration";

import { Gateway } from "../models/gateway";
import { GatewayInstanceCountStore } from "./gateway-instance-count-store";
import { GatewayStore } from "./gateway-store";

describe("GatewayInstanceCountStore", () => {
  const h = setupIntegration({ freshDatabase: true });

  test("should count only gateways with a fresh probe", async () => {
    // Setup
    const connection = poolStoreConnection(h.db);
    const gateways = new GatewayStore(connection);
    const org = await h.factories.organization();
    const addGateway = async (probedAt?: Date) => {
      const gateway = Gateway.create({ orgId: org.id, name: `gw-${randomId()}` });
      await gateways.insert(gateway);
      await gateways.writeTransports({
        id: gateway.id,
        tokenVersion: 0,
        transports: { relayId: null, directAddress: "gw.internal:8443", heartbeat: null, directHeartbeat: null }
      });
      if (probedAt) {
        await gateways.recordProbe(gateway.id, { transport: "direct", at: probedAt, heartbeatTTL: 180 });
      }
    };
    await addGateway(new Date());
    await addGateway(new Date(Date.now() - 2 * 60 * 60 * 1000));
    await addGateway();

    // Action
    const counts = await new GatewayInstanceCountStore(connection).getInstanceCounts({ readFrom: ReadFrom.Primary });

    // Assert
    expect(counts).toEqual({ activeGateways: 1 });
  });
});

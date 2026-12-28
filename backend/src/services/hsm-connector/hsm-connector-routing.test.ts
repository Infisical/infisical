import { RuleViolationError } from "@app/domains/lib/errors";
import { FakeGatewayConnectionService } from "@app/domains/platform/gateway/ce/testing/fake-gateway-connection-service";

import { HsmGatewayCapability } from "./hsm-connector-fns";
import { hsmConnectorRoutingFactory } from "./hsm-connector-routing";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

type TPoolGateway = { id: string; capabilities: Record<string, unknown> };

const buildRouting = (members: TPoolGateway[], healthyIds?: string[]) => {
  const healthy = members.filter((member) => !healthyIds || healthyIds.includes(member.id));
  const selectGatewayFromPool = vi.fn(
    async ({
      exclude,
      filter,
      unavailableMessage
    }: {
      exclude: Set<string>;
      filter: (gateway: TPoolGateway) => boolean;
      unavailableMessage: string;
    }) => {
      const candidate = healthy.find((member) => !exclude.has(member.id) && filter(member));
      if (!candidate) throw new RuleViolationError({ message: unavailableMessage });
      return candidate;
    }
  );
  const gatewayConnectionService = new FakeGatewayConnectionService();
  gatewayConnectionService.agent.responses.set("pkcs11", { ok: true, status: 200, result: { signature: "c2ln" } });
  const getPlatformConnectionDetailsByGatewayId = vi.spyOn(
    gatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId"
  );
  const routing = hsmConnectorRoutingFactory({
    gatewayConnectionService,
    gatewayReadService: {
      findGatewayById: vi.fn(
        async ({ gatewayId }: { gatewayId: string }) => members.find((member) => member.id === gatewayId) ?? null
      )
    } as never,
    gatewayRoutingService: { selectGatewayFromPool, listHealthyGateways: vi.fn(async () => healthy) } as never
  });
  return { routing, getPlatformConnectionDetailsByGatewayId, gatewayConnectionService };
};

const signThroughPool = (
  routing: ReturnType<typeof buildRouting>["routing"],
  requiredCapability?: HsmGatewayCapability,
  connector: { gatewayId: string | null; gatewayPoolId: string | null } = { gatewayId: null, gatewayPoolId: "pool" }
) =>
  routing.dispatchPkcs11({
    connector,
    credentials: { slotLabel: "slot", pin: "pin" },
    endpoint: "/v1/sign",
    params: {},
    requiredCapability
  });

describe("HSM Connector routing", () => {
  test("ML-DSA operations skip pool members that do not advertise ML-DSA support", async () => {
    const { routing, getPlatformConnectionDetailsByGatewayId, gatewayConnectionService } = buildRouting([
      { id: "old-gateway", capabilities: { pkcs11: true } },
      { id: "new-gateway", capabilities: { pkcs11: true, pkcs11MlDsa: true } }
    ]);

    await signThroughPool(routing, HsmGatewayCapability.MlDsa);

    expect(gatewayConnectionService.agent.calls).toHaveLength(1);
    expect(gatewayConnectionService.agent.calls[0]).toMatchObject({
      method: "pkcs11",
      args: { port: FakeGatewayConnectionService.proxyPort, endpoint: "/v1/sign" }
    });

    expect(getPlatformConnectionDetailsByGatewayId).toHaveBeenCalledTimes(1);
    expect(getPlatformConnectionDetailsByGatewayId.mock.calls[0][0]).toMatchObject({ gatewayId: "new-gateway" });
  });

  test("asks to update a pool whose members predate ML-DSA support", async () => {
    const { routing } = buildRouting([
      { id: "old-gateway", capabilities: { pkcs11: true } },
      { id: "current-gateway", capabilities: { pkcs11: true, pkcs11MlDsa: false } }
    ]);

    await expect(signThroughPool(routing, HsmGatewayCapability.MlDsa)).rejects.toThrow(
      /Update the pool's gateways to the latest version/
    );
  });

  test("blames the HSMs when every current pool member reports no ML-DSA support", async () => {
    const { routing } = buildRouting([{ id: "current-gateway", capabilities: { pkcs11: true, pkcs11MlDsa: false } }]);

    await expect(signThroughPool(routing, HsmGatewayCapability.MlDsa)).rejects.toThrow(
      /None of the HSMs attached to the pool's gateways support ML-DSA keys/
    );
  });

  test("an offline pool is reported as offline, not as needing an upgrade", async () => {
    const { routing } = buildRouting([{ id: "new-gateway", capabilities: { pkcs11: true, pkcs11MlDsa: true } }], []);

    await expect(signThroughPool(routing, HsmGatewayCapability.MlDsa)).rejects.toThrow(
      /No HSM-capable gateway available in the pool/
    );
  });

  test("a single gateway without ML-DSA support is refused before it is dialed", async () => {
    const { routing, getPlatformConnectionDetailsByGatewayId } = buildRouting([
      { id: "old-gateway", capabilities: { pkcs11: true } }
    ]);

    await expect(
      signThroughPool(routing, HsmGatewayCapability.MlDsa, { gatewayId: "old-gateway", gatewayPoolId: null })
    ).rejects.toThrow(/Update the gateway to the latest version/);
    expect(getPlatformConnectionDetailsByGatewayId).not.toHaveBeenCalled();
  });

  test("a current single gateway whose HSM lacks ML-DSA is refused with an HSM error", async () => {
    const { routing, getPlatformConnectionDetailsByGatewayId } = buildRouting([
      { id: "current-gateway", capabilities: { pkcs11: true, pkcs11MlDsa: false } }
    ]);

    await expect(
      signThroughPool(routing, HsmGatewayCapability.MlDsa, { gatewayId: "current-gateway", gatewayPoolId: null })
    ).rejects.toThrow(/The HSM attached to the HSM Connector's gateway does not support ML-DSA keys/);
    expect(getPlatformConnectionDetailsByGatewayId).not.toHaveBeenCalled();
  });

  test("a current single gateway whose HSM lacks ML-DSA context support names that capability", async () => {
    const { routing } = buildRouting([
      { id: "current-gateway", capabilities: { pkcs11: true, pkcs11MlDsa: true, pkcs11MlDsaContext: false } }
    ]);

    await expect(
      signThroughPool(routing, HsmGatewayCapability.MlDsaContext, { gatewayId: "current-gateway", gatewayPoolId: null })
    ).rejects.toThrow(/does not support ML-DSA signing with a context string, which composite keys need/);
  });

  test("a single gateway with ML-DSA support is used", async () => {
    const { routing, getPlatformConnectionDetailsByGatewayId } = buildRouting([
      { id: "new-gateway", capabilities: { pkcs11: true, pkcs11MlDsa: true } }
    ]);

    await signThroughPool(routing, HsmGatewayCapability.MlDsa, { gatewayId: "new-gateway", gatewayPoolId: null });

    expect(getPlatformConnectionDetailsByGatewayId.mock.calls[0][0]).toMatchObject({ gatewayId: "new-gateway" });
  });

  test("other operations still use any HSM-capable member", async () => {
    const { routing, getPlatformConnectionDetailsByGatewayId } = buildRouting([
      { id: "old-gateway", capabilities: { pkcs11: true } }
    ]);

    await signThroughPool(routing);

    expect(getPlatformConnectionDetailsByGatewayId.mock.calls[0][0]).toMatchObject({ gatewayId: "old-gateway" });
  });

  test("composite operations skip gateways that support ML-DSA but not ML-DSA context signing", async () => {
    const { routing, getPlatformConnectionDetailsByGatewayId } = buildRouting([
      { id: "ml-dsa-gateway", capabilities: { pkcs11: true, pkcs11MlDsa: true } },
      { id: "context-gateway", capabilities: { pkcs11: true, pkcs11MlDsa: true, pkcs11MlDsaContext: true } }
    ]);

    await signThroughPool(routing, HsmGatewayCapability.MlDsaContext);

    expect(getPlatformConnectionDetailsByGatewayId.mock.calls[0][0]).toMatchObject({ gatewayId: "context-gateway" });
  });

  test("a single gateway without ML-DSA context support is told to update before it is dialed", async () => {
    const { routing, getPlatformConnectionDetailsByGatewayId } = buildRouting([
      { id: "ml-dsa-gateway", capabilities: { pkcs11: true, pkcs11MlDsa: true } }
    ]);

    await expect(
      signThroughPool(routing, HsmGatewayCapability.MlDsaContext, { gatewayId: "ml-dsa-gateway", gatewayPoolId: null })
    ).rejects.toThrow(/does not support composite ML-DSA keys. Update the gateway/);
    expect(getPlatformConnectionDetailsByGatewayId).not.toHaveBeenCalled();
  });
});

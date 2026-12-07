import { TableName, TGatewaysV2Insert } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { gatewayV2DalFactory } from "./gateway-v2-dal";

const HOUR_MS = 60 * 60 * 1000;

describe("gatewayV2DAL.getUsageByRootOrg on Postgres", () => {
  const h = setupIntegration();

  const relay = async () => {
    const [row] = await h
      .db(TableName.Relay)
      .insert({ name: `relay-${Math.random()}`, host: "relay.integration.test" })
      .returning("id");
    return row.id as string;
  };

  const gateway = (orgId: string, fields: Omit<TGatewaysV2Insert, "orgId" | "name"> = {}) =>
    h.db(TableName.GatewayV2).insert({ orgId, name: `gateway-${Math.random()}`, ...fields });

  const usageFor = async (rootOrgId: string) => {
    const usage = await gatewayV2DalFactory(h.db).getUsageByRootOrg();
    return { row: usage.find((r) => r.rootOrgId === rootOrgId), orgIds: usage.map((r) => r.rootOrgId) };
  };

  test("should roll a sub-org's gateways up and split them by transport and reachability", async () => {
    // Setup
    const root = await h.factories.organization();
    const subOrg = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    const relayId = await relay();
    const now = new Date();
    await gateway(root.id, { directAddress: "10.0.0.1:8443", directHeartbeat: now, heartbeatTTL: 180 });
    await gateway(root.id, { relayId, heartbeat: new Date(Date.now() - HOUR_MS), heartbeatTTL: 180 });
    await gateway(root.id, { relayId, directAddress: "10.0.0.2:8443", heartbeat: now, heartbeatTTL: 180 });
    await gateway(subOrg.id);

    // Action
    const { row, orgIds } = await usageFor(root.id);

    // Assert
    expect(row).toMatchObject({
      gateways: 4,
      reachableGateways: 2,
      directOnlyGateways: 1,
      relayOnlyGateways: 1,
      directAndRelayGateways: 1
    });
    expect(orgIds).not.toContain(subOrg.id);
  });

  test("should report the oldest and newest CLI release by version order, not text order", async () => {
    // Setup
    const root = await h.factories.organization();
    const reportedAt = new Date();
    await gateway(root.id, { cliVersion: "0.43.9", cliVersionReportedAt: reportedAt });
    await gateway(root.id, { cliVersion: "0.43.131", cliVersionReportedAt: reportedAt });
    await gateway(root.id, { cliVersion: "0.45.14-devel", cliVersionReportedAt: reportedAt });
    await gateway(root.id, { cliVersion: "devel", cliVersionReportedAt: reportedAt });
    // A CLI before 0.43.131 identifies itself without a version; a gateway never seen by the CLI has neither.
    await gateway(root.id, { cliVersionReportedAt: reportedAt });
    await gateway(root.id);

    // Action
    const { row } = await usageFor(root.id);

    // Assert
    expect(row).toMatchObject({
      gateways: 6,
      oldestCliVersion: "0.43.9",
      newestCliVersion: "0.45.14-devel",
      gatewaysWithUnreportedCliVersion: 1,
      gatewaysWithUnknownCliVersion: 1
    });
  });

  test("should leave out a root org with no gateways", async () => {
    // Setup
    const root = await h.factories.organization();

    // Action
    const { row } = await usageFor(root.id);

    // Assert
    expect(row).toBeUndefined();
  });
});

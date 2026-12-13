import { TableName, TGatewaysV2Insert } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { randomId, setupIntegration } from "@app/domains/lib/testing/integration";
import { PgSqlLock } from "@app/keystore/keystore";

import { Gateway } from "../models/gateway";
import { describeGatewayStoreContract, TGatewayStoreFixture } from "../testing/gateway-store-contract";
import { GATEWAY_LOCK_IDS } from "./gateway-locks";
import { GatewayStore } from "./gateway-store";

describe("GatewayStore", () => {
  const h = setupIntegration();

  const newStore = () => new GatewayStore(poolStoreConnection(h.db, () => h.db));

  const postgresFixture = async (): Promise<TGatewayStoreFixture> => ({
    gatewayStore: newStore(),
    newOrg: async () => {
      const org = await h.factories.organization();
      return { id: org.id, name: org.name };
    },
    newIdentity: async (orgId) => {
      const [identity] = await h
        .db(TableName.Identity)
        .insert({ orgId, name: `identity-${randomId()}` })
        .returning(["id", "name"]);
      return identity as { id: string; name: string };
    },
    newRelay: async () => {
      const [relay] = await h
        .db(TableName.Relay)
        .insert({ name: `relay-${randomId()}`, host: "relay.test" })
        .returning("id");
      return relay.id as string;
    },
    inTransaction: (work) => h.db.transaction((trx) => work(new GatewayStore(singleStoreConnection(trx))))
  });

  describeGatewayStoreContract("postgres", postgresFixture);

  // A gateway on a direct address whose last probe was two hours ago: due for an offline alert.
  const downGateway = async () => {
    const store = newStore();
    const org = await h.factories.organization();
    const gateway = Gateway.create({ orgId: org.id, name: `gw-${randomId()}` });
    await store.insert(gateway);
    await store.writeTransports({
      id: gateway.id,
      tokenVersion: 0,
      transports: { relayId: null, directAddress: "gw.internal:8443", heartbeat: null, directHeartbeat: null }
    });
    await store.recordProbe(gateway.id, {
      transport: "direct",
      at: new Date(Date.now() - 2 * 60 * 60 * 1000),
      heartbeatTTL: 180
    });
    return gateway;
  };

  describe("GATEWAY_LOCK_IDS", () => {
    test("should keep the advisory lock ids the previous release takes", () => {
      // Setup
      const orgId = "6b7c5c0e-3b1f-4d39-9b47-1f0d6c3a2e10";
      const gatewayId = "0f1d1c8a-2b9e-4c62-8f0e-5a4d3c2b1a09";

      // Action
      const ids = [
        GATEWAY_LOCK_IDS.instanceRelayCaInit(),
        GATEWAY_LOCK_IDS.orgGatewayCaInit(orgId),
        GATEWAY_LOCK_IDS.orgRelayCaInit(orgId),
        GATEWAY_LOCK_IDS.pamSessionKey(gatewayId),
        GATEWAY_LOCK_IDS.createGateway(orgId)
      ];

      // Assert
      expect(ids).toEqual([
        PgSqlLock.InstanceRelayConfigInit(),
        PgSqlLock.OrgGatewayV2Init(orgId),
        PgSqlLock.OrgRelayConfigInit(orgId),
        PgSqlLock.GatewayPamSessionKey(gatewayId),
        PgSqlLock.CreateGateway(orgId)
      ]);
    });
  });

  describe("GatewayStore.claimOfflineAlerts", () => {
    test("should refuse to claim outside a transaction and stamp nothing", async () => {
      // Setup
      const gateway = await downGateway();

      // Action
      const result = newStore().claimOfflineAlerts([gateway.id]);

      // Assert
      await expect(result).rejects.toThrow("Claiming gateway offline alerts must run inside a transaction");
      expect((await newStore().listOfflineDue()).map((due) => due.id)).toContain(gateway.id);
    });

    test("should bound the rest of the caller's transaction with a 30 second statement timeout", async () => {
      // Setup
      const gateway = await downGateway();

      // Action
      const timeout = await h.db.transaction(async (trx) => {
        await new GatewayStore(singleStoreConnection(trx)).claimOfflineAlerts([gateway.id]);
        const { rows } = (await trx.raw("SHOW statement_timeout")) as { rows: { statement_timeout: string }[] };
        return rows[0].statement_timeout;
      });

      // Assert
      expect(timeout).toBe("30s");
    });

    test("should give each gateway to only one of two concurrent claims", async () => {
      // Setup
      const gateways = await Promise.all([downGateway(), downGateway(), downGateway()]);
      const ids = gateways.map((gateway) => gateway.id);
      const claim = () =>
        h.db.transaction((trx) => new GatewayStore(singleStoreConnection(trx)).claimOfflineAlerts(ids));

      // Action
      const [first, second] = await Promise.all([claim(), claim()]);

      // Assert
      const claimedIds = [...first, ...second].map((claimed) => claimed.id);
      expect(claimedIds.sort()).toEqual([...ids].sort());
    });
  });

  describe("GatewayStore.delete", () => {
    test("should refuse to delete a gateway a consumer still references, and keep it", async () => {
      // Setup
      const { org, project } = await h.newTenant();
      const store = newStore();
      const gateway = Gateway.create({ orgId: org.id, name: `gw-${randomId()}` });
      await store.insert(gateway);
      await h.db(TableName.HsmConnector).insert({
        projectId: project.id,
        name: `hsm-${randomId()}`.slice(0, 32),
        gatewayId: gateway.id,
        encryptedCredentials: Buffer.from("encrypted")
      });

      // Action
      const result = store.delete(gateway.id);

      // Assert
      await expect(result).rejects.toThrow("Failed to delete gateway because it is attached to active resources");
      expect(await store.findById(gateway.id)).not.toBeNull();
    });
  });

  describe("listUsageByRootOrg", () => {
    const HOUR_MS = 60 * 60 * 1000;

    const relay = async () => {
      const [row] = await h
        .db(TableName.Relay)
        .insert({ name: `relay-${randomId()}`, host: "relay.integration.test" })
        .returning("id");
      return row.id as string;
    };

    const gateway = (orgId: string, fields: Omit<TGatewaysV2Insert, "orgId" | "name"> = {}) =>
      h.db(TableName.GatewayV2).insert({ orgId, name: `gateway-${randomId()}`, ...fields });

    const usageFor = async (rootOrgId: string) => {
      const usage = await newStore().listUsageByRootOrg();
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

    test("should count CLI versions and list each reported version once", async () => {
      // Setup
      const root = await h.factories.organization();
      const reportedAt = new Date();
      await gateway(root.id, { cliVersion: "0.43.9", cliVersionReportedAt: reportedAt });
      await gateway(root.id, { cliVersion: "0.43.9", cliVersionReportedAt: reportedAt });
      await gateway(root.id, { cliVersion: "devel", cliVersionReportedAt: reportedAt });
      // A CLI before 0.43.131 identifies itself without a version; a gateway never seen by the CLI has neither.
      await gateway(root.id, { cliVersionReportedAt: reportedAt });
      await gateway(root.id);

      // Action
      const { row } = await usageFor(root.id);

      // Assert
      expect(row).toMatchObject({ gateways: 5, gatewaysWithUnreportedCliVersion: 1, gatewaysWithUnknownCliVersion: 1 });
      expect(row?.cliVersions.sort()).toEqual(["0.43.9", "devel"]);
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
});

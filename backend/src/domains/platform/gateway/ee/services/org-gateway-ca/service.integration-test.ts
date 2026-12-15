import { Knex } from "knex";

import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";

import { GATEWAY_LOCK_IDS, PostgresGatewayLocks } from "../../data-access/gateway-locks";
import { GatewayPoolStore } from "../../data-access/gateway-pool-store";
import { GatewayStore } from "../../data-access/gateway-store";
import { InstanceRelayCaStore } from "../../data-access/instance-relay-ca-store";
import { OrgGatewayCaStore } from "../../data-access/org-gateway-ca-store";
import { OrgRelayCaStore } from "../../data-access/org-relay-ca-store";
import { RelayStore } from "../../data-access/relay-store";
import { TGatewayStores } from "../dependencies";
import { OrgGatewayCaService } from "./service";

// Polls pg_locks until `count` sessions wait on the advisory key, so the test knows the callers are blocked on it
// rather than guessing with a sleep. Fails when they never wait.
const waitForAdvisoryWaiters = async (db: Knex, key: number, count: number) => {
  for (let attempt = 0; attempt < 5000; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const waiting: { rows: unknown[] } = await db.raw(
      `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = (?::bigint & x'ffffffff'::bigint)`,
      [key]
    );
    if (waiting.rows.length >= count) return;
  }
  throw new Error(`Fewer than ${count} sessions waited on advisory lock ${key}`);
};

describe("OrgGatewayCaService.getOrgCas", () => {
  const h = setupIntegration();

  const buildService = () => {
    const transactionRunner = new TransactionRunner<TGatewayStores>(h.db, (trx) => {
      const connection = singleStoreConnection(trx);
      return {
        gatewayStore: new GatewayStore(connection),
        orgGatewayCaStore: new OrgGatewayCaStore(connection),
        gatewayPoolStore: new GatewayPoolStore(connection),
        relayStore: new RelayStore(connection),
        instanceRelayCaStore: new InstanceRelayCaStore(connection),
        orgRelayCaStore: new OrgRelayCaStore(connection),
        gatewayLocks: new PostgresGatewayLocks(trx)
      };
    });
    const orgGatewayCaStore = new OrgGatewayCaStore(poolStoreConnection(h.db, () => h.db));
    return {
      orgGatewayCaStore,
      orgGatewayCaService: new OrgGatewayCaService(
        transactionRunner,
        orgGatewayCaStore,
        new FakeKmsCore().kmsDataKeyService
      )
    };
  };

  test("should store one CA set and hand both callers the same certificates when two first uses race", async () => {
    // Setup
    const { orgGatewayCaService } = buildService();
    const org = await h.factories.organization();
    const lockKey = GATEWAY_LOCK_IDS.orgGatewayCaInit(org.id);
    let calls!: Promise<Awaited<ReturnType<typeof orgGatewayCaService.getOrgCas>>[]>;

    // Action
    await h.db.transaction(async (trx) => {
      await new PostgresGatewayLocks(trx).orgGatewayCaInit(org.id);
      calls = Promise.all([orgGatewayCaService.getOrgCas(org.id), orgGatewayCaService.getOrgCas(org.id)]);
      await waitForAdvisoryWaiters(h.db, lockKey, 2);
    });
    const [first, second] = await calls;

    // Assert
    const rows = await h.db("org_gateway_config_v2").where({ orgId: org.id });
    expect(rows).toHaveLength(1);
    expect(second).toEqual(first);
  });

  test("should return the stored set without creating another", async () => {
    // Setup
    const { orgGatewayCaService } = buildService();
    const org = await h.factories.organization();
    const first = await orgGatewayCaService.getOrgCas(org.id);

    // Action
    const again = await orgGatewayCaService.getOrgCas(org.id);

    // Assert
    expect(again).toEqual(first);
    expect(await h.db("org_gateway_config_v2").where({ orgId: org.id })).toHaveLength(1);
  });
});

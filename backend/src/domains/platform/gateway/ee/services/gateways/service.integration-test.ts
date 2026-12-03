import { createMongoAbility } from "@casl/ability";
import { Knex } from "knex";

import { TableName } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { OrgPermissionGatewayActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { ResourceAuthMethodType } from "@app/domains/platform/resource-auth/ce/module";
import { FakeResourceAuthMethodService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-auth-method-service";

import { FakeGatewayAttachService } from "../../../ce/testing/fake-gateway-attach-service";
import { FakeGatewayConnectionService } from "../../../ce/testing/fake-gateway-connection-service";
import { GATEWAY_LOCK_IDS, PostgresGatewayLocks } from "../../data-access/gateway-locks";
import { GatewayPoolStore } from "../../data-access/gateway-pool-store";
import { GatewayStore } from "../../data-access/gateway-store";
import { OrgGatewayCaStore } from "../../data-access/org-gateway-ca-store";
import { RelayCaStore } from "../../data-access/relay-ca-store";
import { RelayStore } from "../../data-access/relay-store";
import { FakeRelayCredentialIssuer } from "../../testing/fake-relay-credential-issuer";
import { TGatewayStores, TGatewayUsageReader } from "../dependencies";
import { OrgGatewayCaService } from "../org-gateway-ca/service";
import { GatewayService, MAX_GATEWAYS_PER_ORG } from "./service";

// Polls pg_locks until `count` sessions wait on the advisory key, so both creates are known to be blocked on it.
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

const unused = async (): Promise<never> => {
  throw new Error("not used by createGateway");
};

describe("GatewayService.createGateway on Postgres", () => {
  const h = setupIntegration();

  const build = () => {
    const transactionRunner = new TransactionRunner<TGatewayStores>(h.db, (trx) => {
      const connection = singleStoreConnection(trx);
      return {
        gatewayStore: new GatewayStore(connection),
        gatewayPoolStore: new GatewayPoolStore(connection),
        orgGatewayCaStore: new OrgGatewayCaStore(connection),
        relayStore: new RelayStore(connection),
        relayCaStore: new RelayCaStore(connection),
        gatewayLocks: new PostgresGatewayLocks(trx)
      };
    });
    const connection = poolStoreConnection(h.db, () => h.db);
    const kms = new FakeKmsCore();
    const orgPermissionService = new FakeOrgPermissionService();
    orgPermissionService.getOrgPermission = async () =>
      ActorPermission.of({
        rules: createMongoAbility([
          { action: Object.values(OrgPermissionGatewayActions), subject: OrgPermissionSubjects.Gateway }
        ]).rules,
        usesNewPrivilegeSystem: true
      }) as never;
    const usageReader: TGatewayUsageReader = {
      listForGateway: unused,
      countForGateways: unused,
      listForPool: unused,
      countForPools: unused
    };
    return new GatewayService(
      transactionRunner,
      new GatewayStore(connection),
      new RelayStore(connection),
      orgPermissionService,
      new FakeResourceAuthMethodService(),
      new OrgGatewayCaService(transactionRunner, new OrgGatewayCaStore(connection), kms.kmsDataKeyService),
      new FakeGatewayConnectionService(),
      new FakeRelayCredentialIssuer(),
      usageReader,
      new FakeGatewayAttachService(),
      { buildProxyResolver: () => unused, listReviewDependentNames: async () => [] },
      kms.kmsDataKeyService,
      () => undefined,
      { probe: unused },
      { assertDirectAddressDialable: async () => {} },
      false
    );
  };

  test("should let only one of two concurrent creates take the last slot under the limit", async () => {
    // Setup
    const service = build();
    const org = await h.factories.organization();
    await h
      .db(TableName.GatewayV2)
      .insert(Array.from({ length: MAX_GATEWAYS_PER_ORG - 1 }, () => ({ orgId: org.id, name: `gw-${randomId()}` })));
    const actor = actorContext({ principal: userPrincipal(), org: actorOrg({ id: org.id, name: org.name }) });
    const create = (name: string) =>
      service.createGateway({ actor, name, authMethod: { method: ResourceAuthMethodType.Token } });

    // Action: both creates queue on the org's create lock, then run once it is released.
    let calls: Promise<PromiseSettledResult<unknown>[]> = Promise.resolve([]);
    await h.db.transaction(async (trx) => {
      await new PostgresGatewayLocks(trx).createGateway(org.id);
      calls = Promise.allSettled([create(`a-${randomId()}`), create(`b-${randomId()}`)]);
      await waitForAdvisoryWaiters(h.db, GATEWAY_LOCK_IDS.createGateway(org.id), 2);
    });
    const results = await calls;

    // Assert
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({
      message: `Organization has reached the maximum limit of ${MAX_GATEWAYS_PER_ORG} gateways`
    });
    const [{ count }] = await h.db(TableName.GatewayV2).where({ orgId: org.id }).count("id");
    expect(Number(count)).toBe(MAX_GATEWAYS_PER_ORG);
  });
});

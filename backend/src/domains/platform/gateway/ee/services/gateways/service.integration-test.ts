import { createMongoAbility } from "@casl/ability";
import { Knex } from "knex";

import { TableName } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { OrgPermissionGatewayActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { ResourceAuthMethodType } from "@app/domains/platform/resource-auth/ce/module";
import { FakeResourceAuthMethodService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-auth-method-service";
import { ActorType } from "@app/lib/auth/actor-types";

import { FakeGatewayAttachService } from "../../../ce/testing/fake-gateway-attach-service";
import { FakeGatewayConnectionService } from "../../../ce/testing/fake-gateway-connection-service";
import { GatewayLoadCache } from "../../data-access/gateway-load-cache";
import { GATEWAY_LOCK_IDS, PostgresGatewayLocks } from "../../data-access/gateway-locks";
import { GatewayPoolStore } from "../../data-access/gateway-pool-store";
import { GatewayStore } from "../../data-access/gateway-store";
import { InstanceRelayCaStore } from "../../data-access/instance-relay-ca-store";
import { OrgGatewayCaStore } from "../../data-access/org-gateway-ca-store";
import { OrgRelayCaStore } from "../../data-access/org-relay-ca-store";
import { RelayStore } from "../../data-access/relay-store";
import { FakeHostValidationClient } from "../../testing/fake-host-validation-client";
import { FakeKubernetesGatewayReview } from "../../testing/fake-kubernetes-gateway-review";
import { FakeRelayCredentialIssuer } from "../../testing/fake-relay-credential-issuer";
import { TGatewayStores, TGatewayUsageReader } from "../dependencies";
import { OrgGatewayCaService } from "../org-gateway-ca/service";
import { GatewayService } from "./service";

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

const GATEWAY_CAP = 5;

const unused = async (): Promise<never> => {
  throw new Error("not used by these tests");
};

describe("GatewayService on Postgres", () => {
  const h = setupIntegration();

  const build = () => {
    const transactionRunner = new TransactionRunner<TGatewayStores>(h.db, (trx) => {
      const connection = singleStoreConnection(trx);
      return {
        gatewayStore: new GatewayStore(connection),
        gatewayPoolStore: new GatewayPoolStore(connection),
        orgGatewayCaStore: new OrgGatewayCaStore(connection),
        relayStore: new RelayStore(connection),
        instanceRelayCaStore: new InstanceRelayCaStore(connection),
        orgRelayCaStore: new OrgRelayCaStore(connection),
        gatewayLocks: new PostgresGatewayLocks(trx)
      };
    });
    const connection = poolStoreConnection(h.db, () => h.db);
    const kms = new FakeKmsCore();
    const licenseService = new FakeLicenseService();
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
      listKindForGateway: unused,
      countForGateways: unused,
      listForPool: unused,
      listKindForPool: unused,
      countForPools: unused
    };
    const service = new GatewayService(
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
      new FakeKubernetesGatewayReview(),
      kms.kmsDataKeyService,
      new GatewayLoadCache(new InMemoryKeyStore()),
      { probe: unused },
      new FakeHostValidationClient(),
      false,
      licenseService
    );
    return { service, kms, licenseService };
  };

  test("should let only one of two concurrent createGateway calls take the last slot under the limit", async () => {
    // Setup
    const { service, licenseService } = build();
    const org = await h.factories.organization();
    licenseService.setPlan(org.id, { platformGatewaysPerOrgLimit: GATEWAY_CAP });
    await h
      .db(TableName.GatewayV2)
      .insert(Array.from({ length: GATEWAY_CAP - 1 }, () => ({ orgId: org.id, name: `gw-${randomId()}` })));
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
      message: `Your organization and its sub-organizations already have the maximum of ${GATEWAY_CAP} gateways. Delete gateways you no longer use before creating another.`
    });
    const [{ count }] = await h.db(TableName.GatewayV2).where({ orgId: org.id }).count("id");
    expect(Number(count)).toBe(GATEWAY_CAP);
  });

  test("should store one PAM session key and return it to both of two concurrent first getPamSessionKey calls", async () => {
    // Setup
    const { service, kms } = build();
    const org = await h.factories.organization();
    const [gateway] = await h
      .db(TableName.GatewayV2)
      .insert({ orgId: org.id, name: `gw-${randomId()}` })
      .returning("id");
    const gatewayId = gateway.id as string;
    const actor = {
      ...actorContext({ principal: userPrincipal(), org: actorOrg({ id: org.id, name: org.name }) }),
      principal: { type: ActorType.GATEWAY, id: gatewayId }
    } as TActorContext;

    // Action: both calls queue on the gateway's key lock, then run once it is released.
    let calls: Promise<Buffer[]> = Promise.resolve([]);
    await h.db.transaction(async (trx) => {
      await new PostgresGatewayLocks(trx).pamSessionKey(gatewayId);
      calls = Promise.all([service.getPamSessionKey({ actor }), service.getPamSessionKey({ actor })]);
      await waitForAdvisoryWaiters(h.db, GATEWAY_LOCK_IDS.pamSessionKey(gatewayId), 2);
    });
    const [first, second] = await calls;

    // Assert
    expect(second.equals(first)).toBe(true);
    const stored = await h.db(TableName.GatewayV2).where({ id: gatewayId }).first();
    const { decryptor } = await kms.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: org.id
    });
    expect(decryptor({ cipherTextBlob: stored!.encryptedPamSessionKey! }).equals(first)).toBe(true);
  });
});

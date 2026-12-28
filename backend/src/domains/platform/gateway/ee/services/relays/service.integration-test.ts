import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";
import { TransactionRunner, TTransaction } from "@app/domains/lib/transactions";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { OrgPermissionRelayActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import {
  ResourceAuthMethodType,
  TBindAuthMethodInput,
  TResourceRef
} from "@app/domains/platform/resource-auth/ce/module";
import { FakeResourceAuthMethodService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-auth-method-service";

import { PostgresGatewayLocks } from "../../data-access/gateway-locks";
import { GatewayPoolStore } from "../../data-access/gateway-pool-store";
import { GatewayStore } from "../../data-access/gateway-store";
import { InstanceRelayCaStore } from "../../data-access/instance-relay-ca-store";
import { OrgGatewayCaStore } from "../../data-access/org-gateway-ca-store";
import { OrgRelayCaStore } from "../../data-access/org-relay-ca-store";
import { RelayStore } from "../../data-access/relay-store";
import { AbortingTransactionRunner } from "../../testing/aborting-transaction-runner";
import { FakeHostValidationClient } from "../../testing/fake-host-validation-client";
import { FakeRelayCaService } from "../../testing/fake-relay-ca-service";
import { FakeRelayProbeClient } from "../../testing/fake-relay-probe-client";
import { TGatewayStores } from "../dependencies";
import { RelayService } from "./service";

// Gateway may not import Resource Auth's EE module, so the binding is a real resource_auth_methods row written on the
// transaction Gateway hands to within(tx). This proves Gateway's side: the relay insert and the bind share one
// transaction.
class PostgresBindingResourceAuthMethodService extends FakeResourceAuthMethodService {
  private readonly bindingRows: TransactionRunner<{ insertRelayBinding: (relayId: string) => Promise<void> }>;

  readonly bindFailure: { error: Error | null } = { error: null };

  constructor(db: TDbClient) {
    super();
    this.bindingRows = new TransactionRunner(db, (trx) => ({
      insertRelayBinding: async (relayId: string) => {
        await trx(TableName.ResourceAuthMethod).insert({ relayId, method: ResourceAuthMethodType.Token });
      }
    }));
  }

  within(tx?: TTransaction) {
    const inMemory = super.within();
    return {
      ...inMemory,
      bind: async (input: { resource: TResourceRef; authMethod: TBindAuthMethodInput }) => {
        if (this.bindFailure.error) throw this.bindFailure.error;
        await this.bindingRows.within(tx!).run(({ stores }) => stores.insertRelayBinding(input.resource.id));
        await inMemory.bind(input);
      }
    };
  }
}

describe("RelayService.createRelay on Postgres", () => {
  const h = setupIntegration();

  const build = ({ abort = false }: { abort?: boolean } = {}) => {
    const runner = new TransactionRunner<TGatewayStores>(h.db, (trx) => {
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
    const connection = poolStoreConnection(h.db, () => h.db);
    const relayStore = new RelayStore(connection);
    const orgPermissionService = new FakeOrgPermissionService();
    orgPermissionService.getOrgPermission = async () =>
      ActorPermission.of({
        rules: [{ action: Object.values(OrgPermissionRelayActions), subject: OrgPermissionSubjects.Relay }],
        usesNewPrivilegeSystem: true
      }) as never;
    const resourceAuthMethodService = new PostgresBindingResourceAuthMethodService(h.db);
    const service = new RelayService(
      abort ? new AbortingTransactionRunner(runner) : runner,
      relayStore,
      new GatewayStore(connection),
      new FakeRelayCaService(relayStore),
      orgPermissionService,
      resourceAuthMethodService,
      new FakeRelayProbeClient(),
      new FakeHostValidationClient(),
      new FakeLicenseService()
    );
    return { service, resourceAuthMethodService };
  };

  const newActor = async () => {
    const org = await h.factories.organization();
    return actorContext({ principal: userPrincipal(), org: actorOrg({ id: org.id }) });
  };

  const storedFor = async (orgId: string, name: string) => {
    const relays = await h.db(TableName.Relay).where({ orgId, name });
    const bindings = relays.length
      ? await h.db(TableName.ResourceAuthMethod).whereIn(
          "relayId",
          relays.map((relay) => relay.id as string)
        )
      : [];
    return { relays: relays.length, bindings: bindings.length };
  };

  test("should store the relay and its auth method binding together", async () => {
    // Setup
    const { service } = build();
    const actor = await newActor();
    const name = `relay-${randomId()}`;

    // Action
    await service.createRelay({
      name,
      host: "relay.example.com",
      authMethod: { method: ResourceAuthMethodType.Token },
      actor
    });

    // Assert
    expect(await storedFor(actor.org.id, name)).toEqual({ relays: 1, bindings: 1 });
  });

  test("should roll back the relay and its binding together when the transaction fails after both", async () => {
    // Setup
    const { service } = build({ abort: true });
    const actor = await newActor();
    const name = `relay-${randomId()}`;

    // Action
    const result = service.createRelay({
      name,
      host: "relay.example.com",
      authMethod: { method: ResourceAuthMethodType.Token },
      actor
    });

    // Assert
    await expect(result).rejects.toThrow(AbortingTransactionRunner.MESSAGE);
    expect(await storedFor(actor.org.id, name)).toEqual({ relays: 0, bindings: 0 });
  });

  test("should not keep the relay when its binding fails", async () => {
    // Setup
    const { service, resourceAuthMethodService } = build();
    resourceAuthMethodService.bindFailure.error = new Error("bind failed");
    const actor = await newActor();
    const name = `relay-${randomId()}`;

    // Action
    const result = service.createRelay({
      name,
      host: "relay.example.com",
      authMethod: { method: ResourceAuthMethodType.Token },
      actor
    });

    // Assert
    await expect(result).rejects.toThrow("bind failed");
    expect(await storedFor(actor.org.id, name)).toEqual({ relays: 0, bindings: 0 });
  });
});

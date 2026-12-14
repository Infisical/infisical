import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";
import { TransactionRunner, TTransaction } from "@app/domains/lib/transactions";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import { OrgPermissionGatewayActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { ResourceAuthMethodType, ResourceType, TResourceRef } from "@app/domains/platform/resource-auth/ce/module";
import { FakeResourceAuthMethodService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-auth-method-service";
import { FakeResourceAuthState } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-auth-state";
import { FakeResourceLoginService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-login-service";
import { FakeResourceTokenService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-token-service";

import { FakeGatewayAttachService } from "../../../ce/testing/fake-gateway-attach-service";
import { PostgresGatewayLocks } from "../../data-access/gateway-locks";
import { GatewayPoolStore } from "../../data-access/gateway-pool-store";
import { GatewayStore } from "../../data-access/gateway-store";
import { InstanceRelayCaStore } from "../../data-access/instance-relay-ca-store";
import { OrgGatewayCaStore } from "../../data-access/org-gateway-ca-store";
import { OrgRelayCaStore } from "../../data-access/org-relay-ca-store";
import { RelayStore } from "../../data-access/relay-store";
import { AbortingTransactionRunner } from "../../testing/aborting-transaction-runner";
import { FakeKubernetesGatewayReview } from "../../testing/fake-kubernetes-gateway-review";
import { TGatewayStores } from "../dependencies";
import { GatewayLoginService, TLoginResourceRef } from "./service";

// Gateway may not import Resource Auth's EE module, so the enrollment token is a real row deleted on the transaction
// Gateway hands to within(tx). This proves Gateway's side: the consume and the bump share one transaction.
class PostgresConsumingResourceAuthMethodService extends FakeResourceAuthMethodService {
  private readonly tokenRows: TransactionRunner<{
    deleteToken: (id: string) => Promise<number>;
    deleteGatewayTokens: (gatewayId: string) => Promise<number>;
  }>;

  constructor(db: TDbClient, state: FakeResourceAuthState) {
    super(state);
    this.tokenRows = new TransactionRunner(db, (trx) => ({
      deleteToken: (id: string) => trx(TableName.ResourceTokenAuth).where({ id }).delete(),
      deleteGatewayTokens: (gatewayId: string) =>
        trx(TableName.ResourceTokenAuth)
          .whereIn("authMethodId", trx(TableName.ResourceAuthMethod).select("id").where({ gatewayId }))
          .delete()
    }));
  }

  within(tx?: TTransaction) {
    return {
      ...super.within(),
      consumeEnrollmentToken: async (enrollmentTokenId: string) => {
        const deleted = await this.tokenRows.within(tx!).run(({ stores }) => stores.deleteToken(enrollmentTokenId));
        if (!deleted) throw new RuleViolationError({ message: "Enrollment token has already been used" });
      },
      dropPendingTokens: async (resource: TResourceRef) => {
        await this.tokenRows.within(tx!).run(({ stores }) => stores.deleteGatewayTokens(resource.id));
      }
    };
  }
}

describe("GatewayLoginService.loginWithToken", () => {
  const h = setupIntegration();

  const build = () => {
    const bump = { fails: false };
    const transactionRunner = new TransactionRunner<TGatewayStores>(h.db, (trx) => {
      const connection = singleStoreConnection(trx);
      const gatewayStore = new GatewayStore(connection);
      const bumpTokenVersion = gatewayStore.bumpTokenVersion.bind(gatewayStore);
      gatewayStore.bumpTokenVersion = async (id: string) => {
        if (bump.fails) throw new Error("token version bump failed");
        return bumpTokenVersion(id);
      };
      return {
        gatewayStore,
        orgGatewayCaStore: new OrgGatewayCaStore(connection),
        gatewayPoolStore: new GatewayPoolStore(connection),
        relayStore: new RelayStore(connection),
        instanceRelayCaStore: new InstanceRelayCaStore(connection),
        orgRelayCaStore: new OrgRelayCaStore(connection),
        gatewayLocks: new PostgresGatewayLocks(trx)
      };
    });
    const connection = poolStoreConnection(h.db, () => h.db);
    const state = new FakeResourceAuthState();
    const service = new GatewayLoginService(
      transactionRunner,
      new GatewayStore(connection),
      new RelayStore(connection),
      new FakeOrgPermissionService(),
      new PostgresConsumingResourceAuthMethodService(h.db, state),
      new FakeResourceLoginService(state),
      new FakeResourceTokenService(state),
      new FakeGatewayAttachService(),
      new FakeKubernetesGatewayReview()
    );
    return { service, state, bump };
  };

  const newTokenGateway = async (state: FakeResourceAuthState) => {
    const org = await h.factories.organization();
    const [gateway] = await h
      .db(TableName.GatewayV2)
      .insert({ orgId: org.id, name: `gw-${randomId()}` })
      .returning("id");
    const [method] = await h
      .db(TableName.ResourceAuthMethod)
      .insert({ gatewayId: gateway.id, method: "token" })
      .returning("id");
    const expiresAt = new Date(Date.now() + 3600 * 1000);
    const [enrollmentToken] = await h
      .db(TableName.ResourceTokenAuth)
      .insert({ orgId: org.id, tokenHash: randomId(), expiresAt, authMethodId: method.id })
      .returning("id");
    const resource: TResourceRef = { type: ResourceType.Gateway, id: gateway.id as string };
    const token = `enroll:${randomId()}`;
    state.addEnrollmentToken({ id: enrollmentToken.id, token, bindingId: method.id, resource, expiresAt });
    return { gatewayId: resource.id, token, enrollmentTokenId: enrollmentToken.id as string };
  };

  test("should keep the enrollment token when the token version bump fails", async () => {
    // Setup
    const { service, state, bump } = build();
    const { gatewayId, token, enrollmentTokenId } = await newTokenGateway(state);
    bump.fails = true;

    // Action
    const result = service.loginWithToken({ token, expectedResourceType: ResourceType.Gateway });

    // Assert
    await expect(result).rejects.toThrow("token version bump failed");
    expect(await h.db(TableName.ResourceTokenAuth).where({ id: enrollmentTokenId })).toHaveLength(1);
    expect((await h.db(TableName.GatewayV2).where({ id: gatewayId }).first())?.tokenVersion).toBe(0);
  });

  test("should consume the enrollment token with the token version bump", async () => {
    // Setup
    const { service, state } = build();
    const { gatewayId, token, enrollmentTokenId } = await newTokenGateway(state);

    // Action
    const result = await service.loginWithToken({ token, expectedResourceType: ResourceType.Gateway });

    // Assert
    expect(result.accessToken).toBe(`access:${ResourceType.Gateway}:${gatewayId}:1`);
    expect(await h.db(TableName.ResourceTokenAuth).where({ id: enrollmentTokenId })).toHaveLength(0);
    expect((await h.db(TableName.GatewayV2).where({ id: gatewayId }).first())?.tokenVersion).toBe(1);
  });
});

describe("GatewayLoginService.revokeAccess", () => {
  const h = setupIntegration();

  const build = ({ abort }: { abort: boolean }) => {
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
    const state = new FakeResourceAuthState();
    const resourceAuthMethodService = new PostgresConsumingResourceAuthMethodService(h.db, state);
    const orgPermissionService = new FakeOrgPermissionService();
    orgPermissionService.getOrgPermission = async () =>
      ActorPermission.of({
        rules: [{ action: Object.values(OrgPermissionGatewayActions), subject: OrgPermissionSubjects.Gateway }],
        usesNewPrivilegeSystem: true
      }) as never;
    const service = new GatewayLoginService(
      abort ? new AbortingTransactionRunner(runner) : runner,
      new GatewayStore(connection),
      new RelayStore(connection),
      orgPermissionService,
      resourceAuthMethodService,
      new FakeResourceLoginService(state),
      new FakeResourceTokenService(state),
      new FakeGatewayAttachService(),
      new FakeKubernetesGatewayReview()
    );
    return { service, resourceAuthMethodService };
  };

  // A token-bound gateway with a pending enrollment token and a direct transport.
  const newConnectedGateway = async (resourceAuthMethodService: FakeResourceAuthMethodService) => {
    const org = await h.factories.organization();
    const [gateway] = await h
      .db(TableName.GatewayV2)
      .insert({ orgId: org.id, name: `gw-${randomId()}`, directAddress: "gw.internal:8443" })
      .returning("id");
    const [method] = await h
      .db(TableName.ResourceAuthMethod)
      .insert({ gatewayId: gateway.id, method: "token" })
      .returning("id");
    await h.db(TableName.ResourceTokenAuth).insert({
      orgId: org.id,
      tokenHash: randomId(),
      expiresAt: new Date(Date.now() + 3600 * 1000),
      authMethodId: method.id
    });
    const resource: TLoginResourceRef = { type: ResourceType.Gateway, id: gateway.id as string };
    await resourceAuthMethodService.seed({ resource, authMethod: { method: ResourceAuthMethodType.Token } });
    const actor = actorContext({ principal: userPrincipal(), org: actorOrg({ id: org.id }) });
    return { resource, actor, authMethodId: method.id as string };
  };

  const stored = async (resource: TLoginResourceRef, authMethodId: string) => {
    const gateway = await h.db(TableName.GatewayV2).where({ id: resource.id }).first();
    const tokens = await h.db(TableName.ResourceTokenAuth).where({ authMethodId });
    return { tokenVersion: gateway?.tokenVersion, directAddress: gateway?.directAddress, tokens: tokens.length };
  };

  test("should drop the pending tokens, bump the token version and clear the transports together", async () => {
    // Setup
    const { service, resourceAuthMethodService } = build({ abort: false });
    const { resource, actor, authMethodId } = await newConnectedGateway(resourceAuthMethodService);

    // Action
    await service.revokeAccess({ resource, actor });

    // Assert
    expect(await stored(resource, authMethodId)).toEqual({ tokenVersion: 1, directAddress: null, tokens: 0 });
  });

  test("should roll back the dropped tokens, the version bump and the cleared transports together", async () => {
    // Setup
    const { service, resourceAuthMethodService } = build({ abort: true });
    const { resource, actor, authMethodId } = await newConnectedGateway(resourceAuthMethodService);

    // Action
    const result = service.revokeAccess({ resource, actor });

    // Assert
    await expect(result).rejects.toThrow(AbortingTransactionRunner.MESSAGE);
    expect(await stored(resource, authMethodId)).toEqual({
      tokenVersion: 0,
      directAddress: "gw.internal:8443",
      tokens: 1
    });
  });
});

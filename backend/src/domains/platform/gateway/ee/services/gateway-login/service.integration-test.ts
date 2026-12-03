import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";
import { TransactionRunner, TTransaction } from "@app/domains/lib/transactions";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { ResourceType, TResourceRef } from "@app/domains/platform/resource-auth/ce/module";
import { FakeResourceAuthMethodService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-auth-method-service";
import { FakeResourceAuthState } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-auth-state";
import { FakeResourceLoginService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-login-service";
import { FakeResourceTokenService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-token-service";

import { FakeGatewayAttachService } from "../../../ce/testing/fake-gateway-attach-service";
import { PostgresGatewayLocks } from "../../data-access/gateway-locks";
import { GatewayPoolStore } from "../../data-access/gateway-pool-store";
import { GatewayStore } from "../../data-access/gateway-store";
import { OrgGatewayCaStore } from "../../data-access/org-gateway-ca-store";
import { RelayCaStore } from "../../data-access/relay-ca-store";
import { RelayStore } from "../../data-access/relay-store";
import { TGatewayStores } from "../dependencies";
import { GatewayLoginService } from "./service";

// Gateway may not import Resource Auth's EE module, so the enrollment token is a real row deleted on the transaction
// Gateway hands to within(tx). This proves Gateway's side: the consume and the bump share one transaction.
class PostgresConsumingResourceAuthMethodService extends FakeResourceAuthMethodService {
  private readonly tokenRows: TransactionRunner<{ deleteToken: (id: string) => Promise<number> }>;

  constructor(db: TDbClient, state: FakeResourceAuthState) {
    super(state);
    this.tokenRows = new TransactionRunner(db, (trx) => ({
      deleteToken: (id: string) => trx(TableName.ResourceTokenAuth).where({ id }).delete()
    }));
  }

  within(tx?: TTransaction) {
    return {
      ...super.within(),
      consumeEnrollmentToken: async (enrollmentTokenId: string) => {
        const deleted = await this.tokenRows.within(tx!).run(({ stores }) => stores.deleteToken(enrollmentTokenId));
        if (!deleted) throw new RuleViolationError({ message: "Enrollment token has already been used" });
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
        relayCaStore: new RelayCaStore(connection),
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
      { assertNoProxyCycle: async () => {} }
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

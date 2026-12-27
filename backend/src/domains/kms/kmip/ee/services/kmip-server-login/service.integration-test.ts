import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";
import { TransactionRunner, TTransaction } from "@app/domains/lib/transactions";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import { OrgPermissionKmipServerActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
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

import { buildPostgresKmipStores } from "../../testing/postgres-kmip-stores";
import { KmipServerLoginService } from "./service";

// KMIP may not import Resource Auth's EE module, so the enrollment token is a real row deleted on the transaction KMIP
// hands to within(tx). This proves KMIP's side: the token and the version bump share one transaction.
class PostgresConsumingResourceAuthMethodService extends FakeResourceAuthMethodService {
  beforeConsume?: () => Promise<void>;

  private readonly tokenRows: TransactionRunner<{
    deleteToken: (id: string) => Promise<number>;
    deleteServerTokens: (kmipServerId: string) => Promise<number>;
  }>;

  constructor(db: TDbClient, state: FakeResourceAuthState) {
    super(state);
    this.tokenRows = new TransactionRunner(db, (trx) => ({
      deleteToken: (id: string) => trx(TableName.ResourceTokenAuth).where({ id }).delete(),
      deleteServerTokens: (kmipServerId: string) =>
        trx(TableName.ResourceTokenAuth)
          .whereIn("authMethodId", trx(TableName.ResourceAuthMethod).select("id").where({ kmipServerId }))
          .delete()
    }));
  }

  within(tx?: TTransaction) {
    return {
      ...super.within(),
      consumeEnrollmentToken: async (enrollmentTokenId: string) => {
        await this.beforeConsume?.();
        const deleted = await this.tokenRows.within(tx!).run(({ stores }) => stores.deleteToken(enrollmentTokenId));
        if (!deleted) throw new RuleViolationError({ message: "Enrollment token has already been used" });
      },
      dropPendingTokens: async (resource: TResourceRef) => {
        await this.tokenRows.within(tx!).run(({ stores }) => stores.deleteServerTokens(resource.id));
      }
    };
  }
}

// Resolves for every caller once `count` of them have arrived.
const barrier = (count: number) => {
  let arrived = 0;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return async () => {
    arrived += 1;
    if (arrived === count) open();
    await opened;
  };
};

const setupLogin = (h: ReturnType<typeof setupIntegration>, { failsBump = false }: { failsBump?: boolean } = {}) => {
  const { transactionRunner, kmipServerStore } = buildPostgresKmipStores(h.db, {
    inTransaction: (store) => {
      const bumpTokenVersion = store.bumpTokenVersion.bind(store);
      return Object.assign(store, {
        // Fails after the write, so the bump itself has to roll back too.
        bumpTokenVersion: async (id: string) => {
          const bumped = await bumpTokenVersion(id);
          if (failsBump) throw new Error("token version bump failed");
          return bumped;
        }
      });
    }
  });
  const state = new FakeResourceAuthState();
  const resourceAuthMethodService = new PostgresConsumingResourceAuthMethodService(h.db, state);
  const orgPermissionService = new FakeOrgPermissionService();
  orgPermissionService.getOrgPermission = async () =>
    ActorPermission.of({
      rules: [{ action: Object.values(OrgPermissionKmipServerActions), subject: OrgPermissionSubjects.KmipServer }],
      usesNewPrivilegeSystem: true
    }) as never;
  const service = new KmipServerLoginService(
    transactionRunner,
    kmipServerStore,
    orgPermissionService,
    resourceAuthMethodService,
    new FakeResourceLoginService(state),
    new FakeResourceTokenService(state)
  );

  const newServerWithToken = async () => {
    const org = await h.factories.organization();
    const [{ id: kmipServerId }] = await h
      .db(TableName.KmipServer)
      .insert({ orgId: org.id, name: `kmip-${randomId()}`, hostnamesOrIps: "localhost" })
      .returning("id");
    const [method] = await h
      .db(TableName.ResourceAuthMethod)
      .insert({ kmipServerId, method: ResourceAuthMethodType.Token })
      .returning("id");
    const expiresAt = new Date(Date.now() + 3600 * 1000);
    const [enrollmentToken] = await h
      .db(TableName.ResourceTokenAuth)
      .insert({ orgId: org.id, tokenHash: randomId(), expiresAt, authMethodId: method.id })
      .returning("id");
    const resource: TResourceRef = { type: ResourceType.Kmip, id: kmipServerId };
    await resourceAuthMethodService.seed({ resource, authMethod: { method: ResourceAuthMethodType.Token } });
    const token = `enroll:${randomId()}`;
    state.addEnrollmentToken({ id: enrollmentToken.id, token, bindingId: method.id, resource, expiresAt });

    const stored = async () => ({
      tokenVersion: (await h.db(TableName.KmipServer).where({ id: kmipServerId }).first())?.tokenVersion,
      tokens: (await h.db(TableName.ResourceTokenAuth).where({ authMethodId: method.id })).length
    });
    const actor = actorContext({ principal: userPrincipal(), org: actorOrg({ id: org.id }) });
    return { kmipServerId, token, actor, stored };
  };
  return { service, resourceAuthMethodService, newServerWithToken };
};

describe("KmipServerLoginService.loginWithToken", () => {
  const h = setupIntegration();

  test("should let only one of two logins that present the same token at once through", async () => {
    // Setup
    const { service, resourceAuthMethodService, newServerWithToken } = setupLogin(h);
    const { token, stored } = await newServerWithToken();
    resourceAuthMethodService.beforeConsume = barrier(2);

    // Action
    const results = await Promise.allSettled([service.loginWithToken({ token }), service.loginWithToken({ token })]);

    // Assert
    expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find(({ status }) => status === "rejected")).toMatchObject({
      reason: new RuleViolationError({ message: "Enrollment token has already been used" })
    });
    expect(await stored()).toEqual({ tokenVersion: 1, tokens: 0 });
  });

  test("should leave the token unused when the token version bump fails", async () => {
    // Setup
    const { service, newServerWithToken } = setupLogin(h, { failsBump: true });
    const { token, stored } = await newServerWithToken();

    // Action
    const result = service.loginWithToken({ token });

    // Assert
    await expect(result).rejects.toThrow("token version bump failed");
    expect(await stored()).toEqual({ tokenVersion: 0, tokens: 1 });
  });
});

describe("KmipServerLoginService.revokeAccess", () => {
  const h = setupIntegration();

  test("should drop the pending token and bump the token version", async () => {
    // Setup
    const { service, newServerWithToken } = setupLogin(h);
    const { kmipServerId, actor, stored } = await newServerWithToken();

    // Action
    await service.revokeAccess({ actor, kmipServerId });

    // Assert
    expect(await stored()).toEqual({ tokenVersion: 1, tokens: 0 });
  });

  test("should keep the pending token and the token version when the bump fails", async () => {
    // Setup
    const { service, newServerWithToken } = setupLogin(h, { failsBump: true });
    const { kmipServerId, actor, stored } = await newServerWithToken();

    // Action
    const result = service.revokeAccess({ actor, kmipServerId });

    // Assert
    await expect(result).rejects.toThrow("token version bump failed");
    expect(await stored()).toEqual({ tokenVersion: 0, tokens: 1 });
  });
});

import { createMongoAbility } from "@casl/ability";

import { TableName } from "@app/db/schemas";
import { crypto } from "@app/lib/crypto";

import { RuleViolationError } from "./lib/errors";
import { InMemoryKeyStore } from "./lib/key-store/testing/in-memory-key-store";
import { FakeMailer } from "./lib/mail/testing/fake-mailer";
import { randomId, setupIntegration } from "./lib/testing/integration";
import { sealKnexTransaction } from "./lib/transactions";
import { ActorPermission } from "./platform/access-control/ce/module";
import { EventsModule } from "./platform/events/ce/module";
import { GatewayEeModule } from "./platform/gateway/ee/module";
import { FakeInAppNotificationService } from "./platform/in-app-notifications/ce/testing/fake-in-app-notification-service";
import { FakeKmsCore } from "./platform/kms-core/ce/testing/fake-kms-core";
import { FakeLicenseService } from "./platform/license/ce/testing/fake-license-service";
import {
  OrgPermissionGatewayActions,
  OrgPermissionGatewayPoolActions,
  OrgPermissionSubjects
} from "./platform/organizations/ce/module";
import { actorContext, actorOrg, userPrincipal } from "./platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrgPermissionService } from "./platform/organizations/ce/testing/fake-org-permission-service";
import { FakeOrganizationsService } from "./platform/organizations/ce/testing/fake-organizations-service";
import { KubernetesTokenReviewMode, ResourceAuthMethodType, ResourceType } from "./platform/resource-auth/ce/module";
import { ResourceAuthEeModule } from "./platform/resource-auth/ee/module";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const notUsed = async (): Promise<never> => {
  throw new Error("not used by these tests");
};

// Gateway writes Resource Auth rows through within(tx) inside its own transactions. The domain tests use a Resource
// Auth fake that ignores the transaction, so only this composition shows the two share one connection on Postgres.
describe("Gateway with Resource Auth on Postgres", () => {
  const h = setupIntegration();

  beforeAll(async () => {
    process.env.FIPS_ENABLED = "false";
    await crypto.initialize(async () => null);
  });

  const build = () => {
    const kms = new FakeKmsCore();
    const licenseService = new FakeLicenseService();
    const resourceAuth = new ResourceAuthEeModule({
      db: h.db,
      kmsDataKeyService: kms.kmsDataKeyService,
      envConfig: { AUTH_SECRET: "something-random" }
    });
    const orgPermissionService = new FakeOrgPermissionService();
    orgPermissionService.getOrgPermission = async () =>
      ActorPermission.of({
        rules: createMongoAbility([
          { action: Object.values(OrgPermissionGatewayActions), subject: OrgPermissionSubjects.Gateway },
          { action: Object.values(OrgPermissionGatewayPoolActions), subject: OrgPermissionSubjects.GatewayPool }
        ]).rules,
        usesNewPrivilegeSystem: true
      }) as never;
    // The events module is never started, so its queue and cron go unused.
    const events = new EventsModule({
      db: h.db,
      queueService: {} as never,
      cronJob: {} as never,
      isSecondaryInstance: false,
      isGeneralWorkerRunModeEnabled: false,
      isTelemetryEnabled: false
    });
    const gateway = new GatewayEeModule({
      db: h.db,
      cronJob: {} as never,
      mailer: new FakeMailer(),
      isCloud: false,
      siteUrl: "https://app.integration.test",
      isSecondaryInstance: false,
      keyStore: new InMemoryKeyStore(),
      kmsDataKeyService: kms.kmsDataKeyService,
      kmsRootKeyService: kms.kmsRootKeyService,
      orgPermissionService,
      organizationsService: new FakeOrganizationsService(),
      licenseService,
      eventEmitterService: events.eventEmitterService,
      inAppNotificationService: new FakeInAppNotificationService(),
      serverAdminService: {
        listServerAdminEmails: async () => [],
        listUsers: notUsed,
        grantServerAdmin: notUsed,
        revokeServerAdmin: notUsed,
        isAddressTaken: notUsed,
        within: () => {
          throw new Error("not used");
        }
      },
      membershipService: { listUserRoleAssignmentsInOrgs: async () => [] },
      userService: { listUsersByIds: async () => [] },
      resourceAuthMethodService: resourceAuth.resourceAuthMethodService,
      resourceLoginService: resourceAuth.resourceLoginService,
      resourceTokenService: resourceAuth.resourceTokenService
    });
    return { gateway, resourceAuth, licenseService };
  };

  const tokenVersionOf = async (gatewayId: string) =>
    (await h.db(TableName.GatewayV2).where({ id: gatewayId }).first())!.tokenVersion;

  test("should bind on create, consume the token on login, and drop pending tokens on revoke", async () => {
    // Setup
    const { gateway } = build();
    const org = await h.factories.organization();
    const actor = actorContext({ principal: userPrincipal(), org: actorOrg({ id: org.id, name: org.name }) });

    // Action: create binds the token method in the gateway's transaction.
    const { gateway: created } = await gateway.gatewayService.createGateway({
      actor,
      name: `gw-${org.id.slice(0, 8)}`,
      authMethod: { method: ResourceAuthMethodType.Token }
    });
    const resource = { type: ResourceType.Gateway as const, id: created.id };

    // Assert
    const binding = await h.db(TableName.ResourceAuthMethod).where({ gatewayId: created.id }).first();
    expect(binding).toMatchObject({ method: ResourceAuthMethodType.Token });

    // Action: token login consumes the token in the transaction that bumps the version.
    const before = await tokenVersionOf(created.id);
    const { token } = await gateway.gatewayLoginService.mintEnrollmentToken({ resource, actor });
    const login = await gateway.gatewayLoginService.loginWithToken({
      token,
      expectedResourceType: ResourceType.Gateway
    });

    // Assert
    expect(login).toMatchObject({ resourceId: created.id, orgId: org.id });
    expect(await tokenVersionOf(created.id)).toBe(before + 1);
    await expect(
      gateway.gatewayLoginService.loginWithToken({ token, expectedResourceType: ResourceType.Gateway })
    ).rejects.toThrow();

    // Action: revoke drops the pending token in the transaction that bumps the version.
    await gateway.gatewayLoginService.mintEnrollmentToken({ resource, actor });
    await gateway.gatewayLoginService.revokeAccess({ resource, actor });

    // Assert
    expect(await tokenVersionOf(created.id)).toBe(before + 2);
    const pending = await h
      .db(TableName.ResourceTokenAuth)
      .join(
        TableName.ResourceAuthMethod,
        `${TableName.ResourceAuthMethod}.id`,
        `${TableName.ResourceTokenAuth}.authMethodId`
      )
      .where(`${TableName.ResourceAuthMethod}.gatewayId`, created.id);
    expect(pending).toHaveLength(0);
  });

  test("should refuse to delete a pool a gateway reviews Kubernetes tokens through, naming the gateway", async () => {
    // Setup
    const { gateway, resourceAuth, licenseService } = build();
    const org = await h.factories.organization();
    licenseService.setPlan(org.id, { gatewayPool: true });
    const actor = actorContext({ principal: userPrincipal(), org: actorOrg({ id: org.id, name: org.name }) });
    const pool = await gateway.gatewayPoolService.createGatewayPool({ name: `pool-${randomId()}`, actor });
    const reviewerName = `gw-${randomId()}`;
    const [reviewer] = await h.db(TableName.GatewayV2).insert({ orgId: org.id, name: reviewerName }).returning("id");
    await h.db.transaction((trx) =>
      resourceAuth.resourceAuthMethodService.within(sealKnexTransaction(trx)).bind({
        resource: { type: ResourceType.Gateway, id: reviewer.id as string },
        authMethod: {
          method: ResourceAuthMethodType.Kubernetes,
          config: {
            allowedNamespaces: "",
            allowedNames: "",
            allowedAudience: "",
            verifyTlsCertificate: true,
            tokenReviewMode: KubernetesTokenReviewMode.Gateway,
            gatewayPoolId: pool.id
          }
        }
      })
    );

    // Action
    const deleted = gateway.gatewayPoolService.deleteGatewayPool({ poolId: pool.id, actor });

    // Assert
    await expect(deleted).rejects.toThrow(
      new RuleViolationError({
        message: `Gateway pool '${pool.name}' reviews Kubernetes tokens for '${reviewerName}'. Point them at a different reviewer before deleting this pool.`
      })
    );
    expect(await h.db(TableName.GatewayPool).where({ id: pool.id }).first()).toBeDefined();
  });
});

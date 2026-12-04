import { createMongoAbility } from "@casl/ability";

import { TableName } from "@app/db/schemas";
import { crypto } from "@app/lib/crypto";

import { FakeMailer } from "./lib/mail/testing/fake-mailer";
import { setupIntegration } from "./lib/testing/integration";
import { ActorPermission } from "./platform/access-control/ce/module";
import { EventsModule } from "./platform/events/ce/module";
import { GatewayEeModule } from "./platform/gateway/ee/module";
import { FakeInAppNotificationService } from "./platform/in-app-notifications/ce/testing/fake-in-app-notification-service";
import { FakeKmsCore } from "./platform/kms-core/ce/testing/fake-kms-core";
import { FakeLicenseService } from "./platform/license/ce/testing/fake-license-service";
import { OrgPermissionGatewayActions, OrgPermissionSubjects } from "./platform/organizations/ce/module";
import { actorContext, actorOrg, userPrincipal } from "./platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrgPermissionService } from "./platform/organizations/ce/testing/fake-org-permission-service";
import { FakeOrganizationsService } from "./platform/organizations/ce/testing/fake-organizations-service";
import { ResourceAuthMethodType, ResourceType } from "./platform/resource-auth/ce/module";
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
    const resourceAuth = new ResourceAuthEeModule({
      db: h.db,
      kmsDataKeyService: kms.kmsDataKeyService,
      envConfig: { AUTH_SECRET: "something-random" }
    });
    const orgPermissionService = new FakeOrgPermissionService();
    orgPermissionService.getOrgPermission = async () =>
      ActorPermission.of({
        rules: createMongoAbility([
          { action: Object.values(OrgPermissionGatewayActions), subject: OrgPermissionSubjects.Gateway }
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
    return new GatewayEeModule({
      db: h.db,
      cronJob: {} as never,
      mailer: new FakeMailer(),
      isCloud: false,
      isSecondaryInstance: false,
      getLoadTracker: () => undefined,
      kmsDataKeyService: kms.kmsDataKeyService,
      kmsRootKeyService: kms.kmsRootKeyService,
      orgPermissionService,
      organizationsService: new FakeOrganizationsService(),
      licenseService: new FakeLicenseService(),
      eventEmitterService: events.eventEmitterService,
      inAppNotificationService: new FakeInAppNotificationService(),
      serverAdminService: {
        listServerAdminEmails: async () => [],
        listUsers: notUsed,
        grantServerAdmin: notUsed,
        revokeServerAdmin: notUsed
      },
      membershipService: { listUserRoleAssignmentsInOrgs: async () => [] },
      userService: { listUsersByIds: async () => [] },
      resourceAuthMethodService: resourceAuth.resourceAuthMethodService,
      resourceLoginService: resourceAuth.resourceLoginService,
      resourceTokenService: resourceAuth.resourceTokenService
    });
  };

  const tokenVersionOf = async (gatewayId: string) =>
    (await h.db(TableName.GatewayV2).where({ id: gatewayId }).first())!.tokenVersion;

  test("should bind on create, consume the token on login, and drop pending tokens on revoke", async () => {
    // Setup
    const gateway = build();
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
});

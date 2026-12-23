import { RuleViolationError } from "@app/domains/lib/errors";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { LoginMethod } from "@app/domains/platform/instance-config-core/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  actorContext,
  actorOrg,
  identityPrincipal,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { UserAliasType } from "@app/domains/platform/user-accounts/ce/module";
import { buildUserAccounts } from "@app/domains/platform/user-accounts/ce/testing/build-user-accounts";
import { FakeMicrosoftTeamsIntegrationService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-microsoft-teams-integration-service";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { InstanceSettingsService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterAll(() => {
  delete process.env.FIPS_ENABLED;
});

const arrange = () => {
  const accessControl = buildAccessControl();
  const organizations = buildOrganizations(accessControl);
  const accounts = buildUserAccounts({
    ...accessControl,
    orgPermissionService: organizations.orgPermissionService,
    actorContextService: organizations.actorContextService,
    ssoSessionService: organizations.ssoSessionService,
    organizationsService: organizations.organizationsService!
  });
  const instanceConfigService = new FakeInstanceConfigService();
  const teams = new FakeMicrosoftTeamsIntegrationService();
  const service = new InstanceSettingsService(
    instanceConfigService,
    accounts.federatedAccountService,
    teams,
    new FakeLicenseService(),
    {
      isMigrationModeOn: false,
      isSecretScanningDisabled: false,
      kubernetesAutoFetchServiceAccountToken: false,
      paramsFolderSecretDetectionEnabled: false,
      isClickhouseAuditLogEnabled: false,
      isInfraManagementEnabled: false,
      isSetupTokenConfigured: true,
      maxSecretsPerBatchRequest: 50
    }
  );
  const org = actorOrg();
  const admin = accounts.userStore.add({
    username: "ada@corp.com",
    email: "ada@corp.com",
    authMethods: [AuthMethod.EMAIL]
  });
  const asAdmin = () => actorContext({ principal: userPrincipal({ id: admin.id }), org });
  return { ...accounts, service, instanceConfigService, teams, org, admin, asAdmin };
};

describe("InstanceSettingsService.getConfigView", () => {
  test("should give an anonymous caller the public fields, with the runtime values and the newest release", async () => {
    // Setup
    const { service } = arrange();

    // Action
    const view = await service.getConfigView({
      principal: undefined,
      isSignedIn: false,
      latestAvailableVersion: "v1.2.3"
    });

    // Assert
    expect(view).toMatchObject({
      initialized: false,
      isInstanceSetupTokenRequired: true,
      maxSecretsPerBatchRequest: 50,
      latestAvailableVersion: "v1.2.3"
    });
    expect(view).not.toHaveProperty("instanceId");
    expect(view).not.toHaveProperty("fipsEnabled");
  });

  test("should give a signed-in user who is not an instance admin no admin field", async () => {
    // Setup
    const { service } = arrange();

    // Action
    const view = await service.getConfigView({
      principal: userPrincipal(),
      isSignedIn: true,
      latestAvailableVersion: null
    });

    // Assert
    expect(view).toMatchObject({ fipsEnabled: false, isInfraManagementEnabled: false });
    expect(view).not.toHaveProperty("adminIdentityIds");
  });

  test.each([
    ["a server admin user", userPrincipal({ isSuperAdmin: true })],
    ["an instance admin identity", identityPrincipal({ isInstanceAdmin: true })]
  ])("should give %s every field", async (_name, principal) => {
    // Setup
    const { service } = arrange();

    // Action
    const view = await service.getConfigView({ principal, isSignedIn: true, latestAvailableVersion: null });

    // Assert
    expect(view).toMatchObject({ isOfflineUsageReportsEnabled: false, isMigrationModeOn: false });
    expect(view).toHaveProperty("instanceId");
    expect(view).toHaveProperty("adminIdentityIds");
  });
});

describe("InstanceSettingsService.updateConfig", () => {
  test("should save the settings", async () => {
    // Setup
    const { service, instanceConfigService, asAdmin } = arrange();

    // Action
    const settings = await service.updateConfig({
      actor: asAdmin(),
      patch: { allowSignUp: false },
      latestAvailableVersion: null
    });

    // Assert
    expect(settings.allowSignUp).toBe(false);
    expect((await instanceConfigService.getSettings()).allowSignUp).toBe(false);
  });

  test("should answer an instance admin's view, with the runtime values", async () => {
    // Setup
    const { service, asAdmin } = arrange();

    // Action
    const view = await service.updateConfig({
      actor: asAdmin(),
      patch: { allowSignUp: false },
      latestAvailableVersion: "v1.2.3"
    });

    // Assert
    expect(view).toMatchObject({
      allowSignUp: false,
      maxSecretsPerBatchRequest: 50,
      latestAvailableVersion: "v1.2.3",
      isMigrationModeOn: false
    });
    expect(view).toHaveProperty("passwordPolicy");
    expect(view).toHaveProperty("instanceId");
  });

  test("should refuse login methods that leave the admin none of their own, and save nothing", async () => {
    // Setup
    const { service, instanceConfigService, asAdmin } = arrange();

    // Action
    const result = service.updateConfig({
      actor: asAdmin(),
      patch: { enabledLoginMethods: [LoginMethod.SAML] },
      latestAvailableVersion: null
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        name: "SUPER_ADMIN_AUTH_METHOD_LOCKOUT",
        message: "You must configure at least one auth method to prevent account lockout"
      })
    );
    expect((await instanceConfigService.getSettings()).enabledLoginMethods ?? null).toBeNull();
  });

  test("should accept login methods the admin can still sign in with through an SSO alias", async () => {
    // Setup
    const { service, userAliasStore, admin, org, asAdmin } = arrange();
    userAliasStore.add(admin.id, { aliasType: UserAliasType.SAML, externalId: "ada", orgId: org.id });

    // Action
    const settings = await service.updateConfig({
      actor: asAdmin(),
      patch: { enabledLoginMethods: [LoginMethod.SAML] },
      latestAvailableVersion: null
    });

    // Assert
    expect(settings.enabledLoginMethods).toEqual([LoginMethod.SAML]);
  });

  test("should not hold a machine identity admin to the lockout rule", async () => {
    // Setup
    const { service, org } = arrange();
    const actor = actorContext({ principal: identityPrincipal(), org });

    // Action
    const settings = await service.updateConfig({
      actor,
      patch: { enabledLoginMethods: [LoginMethod.SAML] },
      latestAvailableVersion: null
    });

    // Assert
    expect(settings.enabledLoginMethods).toEqual([LoginMethod.SAML]);
  });

  test("should rebuild the Teams bot once its credentials are complete", async () => {
    // Setup
    const { service, teams, asAdmin } = arrange();

    // Action
    await service.updateConfig({
      actor: asAdmin(),
      patch: { microsoftTeamsAppId: "app" },
      latestAvailableVersion: null
    });
    const rebuildsWhileIncomplete = teams.rebuilds.length;
    await service.updateConfig({
      actor: asAdmin(),
      patch: { microsoftTeamsClientSecret: "secret", microsoftTeamsBotId: "bot" },
      latestAvailableVersion: null
    });

    // Assert
    expect(rebuildsWhileIncomplete).toBe(0);
    expect(teams.rebuilds).toMatchObject([{ appId: "app", clientSecret: "secret" }]);
  });

  test("should leave the Teams bot alone when no Teams credential changed", async () => {
    // Setup
    const { service, teams, asAdmin } = arrange();

    // Action
    await service.updateConfig({ actor: asAdmin(), patch: { allowSignUp: false }, latestAvailableVersion: null });

    // Assert
    expect(teams.rebuilds).toEqual([]);
  });
});

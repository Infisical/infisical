import { TInstanceConfigSettings } from "@app/domains/platform/instance-config-core/ce/module";

import { InstanceConfigAudience, TInstanceRuntime } from "./instance-config-audience";

const settings = (overrides: Partial<TInstanceConfigSettings> = {}): TInstanceConfigSettings => ({
  id: "00000000-0000-0000-0000-000000000000",
  instanceId: "11111111-1111-1111-1111-111111111111",
  initialized: true,
  allowSignUp: true,
  allowedSignUpDomain: null,
  trustLdapEmails: false,
  defaultAuthOrgId: null,
  enabledLoginMethods: null,
  authConsentContent: null,
  pageFrameContent: null,
  adminIdentityIds: ["identity-1"],
  fipsEnabled: false,
  onboardingCompleted: true,
  allowedStorageHostnames: null,
  slackCommandsEnabled: false,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
  defaultAuthOrgSlug: null,
  defaultAuthOrgAuthEnforced: null,
  defaultAuthOrgAuthMethod: null,
  ...overrides
});

const runtime = (overrides: Partial<TInstanceRuntime> = {}): TInstanceRuntime => ({
  fipsEnabled: true,
  isMigrationModeOn: false,
  isSecretScanningDisabled: false,
  isPublicSecretSharingDisabled: false,
  v4RolloutPercentage: 25,
  kubernetesAutoFetchServiceAccountToken: false,
  paramsFolderSecretDetectionEnabled: false,
  isOfflineUsageReportsEnabled: false,
  isClickhouseAuditLogEnabled: false,
  isInfraManagementEnabled: true,
  isSetupTokenConfigured: false,
  maxSecretsPerBatchRequest: null,
  latestAvailableVersion: "v1.2.3",
  ...overrides
});

const ADMIN_ONLY = ["instanceId", "createdAt", "adminIdentityIds", "trustLdapEmails", "isMigrationModeOn"];
const SIGNED_IN_ONLY = ["fipsEnabled", "isInfraManagementEnabled"];

describe("InstanceConfigAudience.view", () => {
  test("should show an anonymous caller what the login and setup pages need and nothing else", () => {
    // Action
    const view = InstanceConfigAudience.of({ isInstanceAdmin: false, isSignedIn: false }).view(settings(), runtime());

    // Assert
    expect(view).toMatchObject({ initialized: true, v4RolloutPercentage: 25, latestAvailableVersion: "v1.2.3" });
    [...SIGNED_IN_ONLY, ...ADMIN_ONLY].forEach((field) => expect(view).not.toHaveProperty(field));
  });

  test("should add the FIPS and infra flags for a signed-in user, and still no admin field", () => {
    // Action
    const view = InstanceConfigAudience.of({ isInstanceAdmin: false, isSignedIn: true }).view(settings(), runtime());

    // Assert
    expect(view).toMatchObject({ fipsEnabled: true, isInfraManagementEnabled: true });
    ADMIN_ONLY.forEach((field) => expect(view).not.toHaveProperty(field));
  });

  test("should show an instance admin everything", () => {
    // Action
    const view = InstanceConfigAudience.of({ isInstanceAdmin: true, isSignedIn: true }).view(settings(), runtime());

    // Assert
    expect(view).toMatchObject({
      instanceId: "11111111-1111-1111-1111-111111111111",
      adminIdentityIds: ["identity-1"],
      fipsEnabled: true,
      isMigrationModeOn: false
    });
  });

  test.each([
    [false, true, true],
    [true, true, false],
    [false, false, false]
  ])(
    "should require the setup token when initialized is %s and a token is configured %s: %s",
    (initialized, isSetupTokenConfigured, expected) => {
      // Action
      const view = InstanceConfigAudience.of({ isInstanceAdmin: false, isSignedIn: false }).view(
        settings({ initialized }),
        runtime({ isSetupTokenConfigured })
      );

      // Assert
      expect(view.isInstanceSetupTokenRequired).toBe(expected);
    }
  );
});

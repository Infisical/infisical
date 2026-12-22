import { TInstanceConfigSettings } from "@app/domains/platform/instance-config-core/ce/module";
import { PASSWORD_POLICY, PKCS12_PASSWORD_POLICY } from "@app/lib/validator/password-policy";

// Values that come from the running instance, not the stored settings.
export type TInstanceRuntime = {
  fipsEnabled: boolean;
  isMigrationModeOn: boolean;
  isSecretScanningDisabled: boolean;
  isPublicSecretSharingDisabled: boolean;
  v4RolloutPercentage: number;
  kubernetesAutoFetchServiceAccountToken: boolean;
  paramsFolderSecretDetectionEnabled: boolean;
  isOfflineUsageReportsEnabled: boolean;
  isClickhouseAuditLogEnabled: boolean;
  isInfraManagementEnabled: boolean;
  isSetupTokenConfigured: boolean;
  maxSecretsPerBatchRequest: number | null;
  latestAvailableVersion: string | null;
};

type TAudience = "anonymous" | "signed-in" | "instance-admin";

// Who is reading the config. The login and setup pages read it signed out, so each audience only gets what its
// screens need.
export class InstanceConfigAudience {
  private constructor(private readonly audience: TAudience) {}

  static of({
    isInstanceAdmin,
    isSignedIn
  }: {
    isInstanceAdmin: boolean;
    isSignedIn: boolean;
  }): InstanceConfigAudience {
    if (isInstanceAdmin) return new InstanceConfigAudience("instance-admin");
    return new InstanceConfigAudience(isSignedIn ? "signed-in" : "anonymous");
  }

  view(settings: TInstanceConfigSettings, runtime: TInstanceRuntime) {
    const forAnyone = {
      id: settings.id,
      initialized: settings.initialized,
      allowSignUp: settings.allowSignUp,
      allowedSignUpDomain: settings.allowedSignUpDomain,
      defaultAuthOrgId: settings.defaultAuthOrgId,
      defaultAuthOrgSlug: settings.defaultAuthOrgSlug,
      defaultAuthOrgAuthEnforced: settings.defaultAuthOrgAuthEnforced,
      defaultAuthOrgAuthMethod: settings.defaultAuthOrgAuthMethod,
      enabledLoginMethods: settings.enabledLoginMethods,
      passwordPolicy: PASSWORD_POLICY,
      pkcs12PasswordPolicy: PKCS12_PASSWORD_POLICY,
      authConsentContent: settings.authConsentContent,
      pageFrameContent: settings.pageFrameContent,
      allowedStorageHostnames: settings.allowedStorageHostnames,
      isPublicSecretSharingDisabled: runtime.isPublicSecretSharingDisabled,
      v4RolloutPercentage: runtime.v4RolloutPercentage,
      isClickhouseAuditLogEnabled: runtime.isClickhouseAuditLogEnabled,
      // After setup the token gates nothing.
      isInstanceSetupTokenRequired: !settings.initialized && runtime.isSetupTokenConfigured,
      maxSecretsPerBatchRequest: runtime.maxSecretsPerBatchRequest,
      latestAvailableVersion: runtime.latestAvailableVersion
    };
    if (this.audience === "anonymous") return forAnyone;

    const forSignedIn = {
      ...forAnyone,
      fipsEnabled: runtime.fipsEnabled,
      isInfraManagementEnabled: runtime.isInfraManagementEnabled
    };
    if (this.audience === "signed-in") return forSignedIn;

    return {
      ...forSignedIn,
      instanceId: settings.instanceId,
      createdAt: settings.createdAt,
      trustLdapEmails: settings.trustLdapEmails,
      onboardingCompleted: settings.onboardingCompleted,
      adminIdentityIds: settings.adminIdentityIds,
      isMigrationModeOn: runtime.isMigrationModeOn,
      isSecretScanningDisabled: runtime.isSecretScanningDisabled,
      kubernetesAutoFetchServiceAccountToken: runtime.kubernetesAutoFetchServiceAccountToken,
      paramsFolderSecretDetectionEnabled: runtime.paramsFolderSecretDetectionEnabled,
      isOfflineUsageReportsEnabled: runtime.isOfflineUsageReportsEnabled
    };
  }
}

export type TInstanceConfigView = ReturnType<InstanceConfigAudience["view"]>;

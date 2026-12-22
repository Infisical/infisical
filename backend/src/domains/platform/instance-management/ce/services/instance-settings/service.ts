import { TActorContext } from "@app/domains/lib/actor-context";
import {
  InstanceAdminAccess,
  LoginPolicy,
  ReadFrom,
  TInstanceConfigPatch,
  TInstanceConfigService,
  TInstanceConfigSettings
} from "@app/domains/platform/instance-config-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TFederatedAccountService } from "@app/domains/platform/user-accounts/ce/module";
import { TMicrosoftTeamsIntegrationService } from "@app/domains/platform/workflow-integrations/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { TPrincipal } from "@app/lib/auth/principal";
import { crypto } from "@app/lib/crypto/cryptography";

import { InstanceConfigAudience, TInstanceConfigView, TInstanceRuntime } from "../../models/instance-config-audience";

// The part of the runtime that comes from the process env, fixed at boot.
export type TInstanceRuntimeConfig = Pick<
  TInstanceRuntime,
  | "isMigrationModeOn"
  | "isSecretScanningDisabled"
  | "kubernetesAutoFetchServiceAccountToken"
  | "paramsFolderSecretDetectionEnabled"
  | "isClickhouseAuditLogEnabled"
  | "isInfraManagementEnabled"
  | "isSetupTokenConfigured"
  | "maxSecretsPerBatchRequest"
>;

// The instance settings as the admin console changes them. Callers check that the actor is an instance admin.
export type TInstanceSettingsService = {
  // The instance config as the caller may see it: the login and setup pages read it signed out, so only an instance
  // admin gets all of it. No principal is an anonymous caller.
  getConfigView(input: {
    principal: TPrincipal | undefined;
    isSignedIn: boolean;
    latestAvailableVersion: string | null;
  }): Promise<TInstanceConfigView>;
  // Refuses login methods that would lock the admin making the change out of their own account.
  updateConfig(input: { actor: TActorContext; patch: TInstanceConfigPatch }): Promise<TInstanceConfigSettings>;
};

export class InstanceSettingsService implements TInstanceSettingsService {
  constructor(
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly federatedAccountService: TFederatedAccountService,
    private readonly microsoftTeamsIntegrationService: TMicrosoftTeamsIntegrationService,
    private readonly licenseService: Pick<TLicenseService, "hasOfflineLicenseKey">,
    private readonly runtimeConfig: TInstanceRuntimeConfig
  ) {}

  async getConfigView({
    principal,
    isSignedIn,
    latestAvailableVersion
  }: {
    principal: TPrincipal | undefined;
    isSignedIn: boolean;
    latestAvailableVersion: string | null;
  }): Promise<TInstanceConfigView> {
    const settings = await this.instanceConfigService.getSettings();
    const { DISABLE_PUBLIC_SECRET_SHARING, V4_ROLLOUT_PERCENTAGE } =
      await this.instanceConfigService.getOverridableEnv();
    const audience = InstanceConfigAudience.of({
      isInstanceAdmin: InstanceAdminAccess.of(principal).isHeld,
      isSignedIn
    });
    return audience.view(settings, {
      ...this.runtimeConfig,
      fipsEnabled: crypto.isFipsModeEnabled(),
      isPublicSecretSharingDisabled: DISABLE_PUBLIC_SECRET_SHARING,
      v4RolloutPercentage: V4_ROLLOUT_PERCENTAGE,
      isOfflineUsageReportsEnabled: this.licenseService.hasOfflineLicenseKey(),
      latestAvailableVersion
    });
  }

  async updateConfig({
    actor,
    patch
  }: {
    actor: TActorContext;
    patch: TInstanceConfigPatch;
  }): Promise<TInstanceConfigSettings> {
    // A machine identity admin signs in with none of the login methods, so there is nothing to lock it out of.
    if (patch.enabledLoginMethods && actor.principal.type === ActorType.USER) {
      const heldByAdmin = await this.federatedAccountService.findSignInMethods(actor.principal.id);
      if (heldByAdmin) LoginPolicy.assertKeepsAccess(patch.enabledLoginMethods, heldByAdmin);
    }

    const settings = await this.instanceConfigService.updateConfig(patch);

    if (patch.microsoftTeamsAppId || patch.microsoftTeamsClientSecret || patch.microsoftTeamsBotId) {
      const { credentials, configUpdatedAt } = await this.instanceConfigService.getMicrosoftTeamsCredentials({
        readFrom: ReadFrom.Primary
      });
      if (credentials.isComplete()) {
        this.microsoftTeamsIntegrationService.reinitializeBot({
          appId: credentials.appId,
          clientSecret: credentials.clientSecret,
          configUpdatedAt
        });
      }
    }

    return settings;
  }
}

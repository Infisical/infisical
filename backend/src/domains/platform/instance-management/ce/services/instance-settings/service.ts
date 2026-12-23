import { TActorContext } from "@app/domains/lib/actor-context";
import {
  InstanceAdminAccess,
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

// The runtime values that come from env, fixed at boot.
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

// Callers check the actor is an instance admin.
export type TInstanceSettingsService = {
  // Only an instance admin sees everything, since the login and setup pages read this signed out. No principal means
  // nobody is signed in.
  getConfigView(input: {
    principal: TPrincipal | undefined;
    isSignedIn: boolean;
    latestAvailableVersion: string | null;
  }): Promise<TInstanceConfigView>;
  // Refuses login methods that would lock out the admin making the change. Returns what getConfigView would.
  updateConfig(input: {
    actor: TActorContext;
    patch: TInstanceConfigPatch;
    latestAvailableVersion: string | null;
  }): Promise<TInstanceConfigView>;
};

export class InstanceSettingsService implements TInstanceSettingsService {
  constructor(
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly federatedAccountService: TFederatedAccountService,
    private readonly microsoftTeamsIntegrationService: TMicrosoftTeamsIntegrationService,
    private readonly licenseService: TLicenseService,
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
    const audience = InstanceConfigAudience.of({
      isInstanceAdmin: InstanceAdminAccess.of(principal).isHeld,
      isSignedIn
    });
    return this.viewFor(audience, settings, latestAvailableVersion);
  }

  async updateConfig({
    actor,
    patch,
    latestAvailableVersion
  }: {
    actor: TActorContext;
    patch: TInstanceConfigPatch;
    latestAvailableVersion: string | null;
  }): Promise<TInstanceConfigView> {
    // A machine identity admin uses none of the login methods, so it can't be locked out.
    if (patch.enabledLoginMethods && actor.principal.type === ActorType.USER) {
      const heldByAdmin = await this.federatedAccountService.findSignInMethods(actor.principal.id);
      if (heldByAdmin) {
        const loginPolicy = await this.instanceConfigService.getLoginPolicy();
        loginPolicy.changeLoginMethods(patch.enabledLoginMethods).assertKeepsAccess(heldByAdmin);
      }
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

    const audience = InstanceConfigAudience.of({ isInstanceAdmin: true, isSignedIn: true });
    return this.viewFor(audience, settings, latestAvailableVersion);
  }

  private async viewFor(
    audience: InstanceConfigAudience,
    settings: TInstanceConfigSettings,
    latestAvailableVersion: string | null
  ): Promise<TInstanceConfigView> {
    const { DISABLE_PUBLIC_SECRET_SHARING, V4_ROLLOUT_PERCENTAGE } =
      await this.instanceConfigService.getOverridableEnv();
    return audience.view(settings, {
      ...this.runtimeConfig,
      fipsEnabled: crypto.isFipsModeEnabled(),
      isPublicSecretSharingDisabled: DISABLE_PUBLIC_SECRET_SHARING,
      v4RolloutPercentage: V4_ROLLOUT_PERCENTAGE,
      isOfflineUsageReportsEnabled: this.licenseService.hasOfflineLicenseKey(),
      latestAvailableVersion
    });
  }
}

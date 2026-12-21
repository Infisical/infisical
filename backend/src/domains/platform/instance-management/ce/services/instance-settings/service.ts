import { TActorContext } from "@app/domains/lib/actor-context";
import {
  LoginPolicy,
  ReadFrom,
  TInstanceConfigPatch,
  TInstanceConfigService,
  TInstanceConfigSettings
} from "@app/domains/platform/instance-config-core/ce/module";
import { TFederatedAccountService } from "@app/domains/platform/user-accounts/ce/module";
import { TMicrosoftTeamsIntegrationService } from "@app/domains/platform/workflow-integrations/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

// The instance settings as the admin console changes them. Callers check that the actor is an instance admin.
export type TInstanceSettingsService = {
  // Refuses login methods that would lock the admin making the change out of their own account.
  updateConfig(input: { actor: TActorContext; patch: TInstanceConfigPatch }): Promise<TInstanceConfigSettings>;
};

export class InstanceSettingsService implements TInstanceSettingsService {
  constructor(
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly federatedAccountService: TFederatedAccountService,
    private readonly microsoftTeamsIntegrationService: TMicrosoftTeamsIntegrationService
  ) {}

  async updateConfig({
    actor,
    patch
  }: {
    actor: TActorContext;
    patch: TInstanceConfigPatch;
  }): Promise<TInstanceConfigSettings> {
    // A machine identity admin signs in with none of the login methods, so there is nothing to lock it out of.
    if (patch.enabledLoginMethods && actor.principal.type === ActorType.USER) {
      const signInMethods = await this.federatedAccountService.findSignInMethods(actor.principal.id);
      if (signInMethods) LoginPolicy.assertKeepsAccess(patch.enabledLoginMethods, signInMethods);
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

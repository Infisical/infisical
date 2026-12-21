import { TMicrosoftTeamsIntegrationService } from "@app/domains/platform/workflow-integrations/ce/module";

const notFaked = (method: string) => async (): Promise<never> => {
  throw new Error(`FakeMicrosoftTeamsIntegrationService does not fake ${method}`);
};

// Records the bot rebuilds the instance settings ask for. Nothing else of the service is faked.
export class FakeMicrosoftTeamsIntegrationService implements TMicrosoftTeamsIntegrationService {
  readonly rebuilds: { appId: string; clientSecret: string; configUpdatedAt: Date }[] = [];

  readonly getClientId = notFaked("getClientId");

  readonly complete = notFaked("complete");

  readonly list = notFaked("list");

  readonly getById = notFaked("getById");

  readonly update = notFaked("update");

  readonly delete = notFaked("delete");

  readonly checkInstallationStatus = notFaked("checkInstallationStatus");

  readonly getTeams = notFaked("getTeams");

  readonly handleBotMessage = notFaked("handleBotMessage");

  readonly start = notFaked("start");

  readonly syncBotWithConfig = notFaked("syncBotWithConfig");

  reinitializeBot(input: { appId: string; clientSecret: string; configUpdatedAt: Date }): void {
    this.rebuilds.push(input);
  }
}

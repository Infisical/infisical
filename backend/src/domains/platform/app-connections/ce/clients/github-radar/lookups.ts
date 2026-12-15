import { TActorContext } from "@app/domains/lib/actor-context";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TGitHubRadarConnection } from "../../models/providers/github-radar/github-radar-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { GitHubRadarClient } from "./client";

/** What the GitHub Radar connection routes look up, as the actor. */
export class GitHubRadarLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly instanceConfigService: TInstanceConfigService
  ) {}

  async listRepositories(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TGitHubRadarConnection>(
      AppConnectionProvider.GitHubRadar,
      connectionId,
      actor
    );

    const repositories = await new GitHubRadarClient(appConnection, this.instanceConfigService).listRepositories();

    return repositories.map((repo) => ({ id: repo.id, name: repo.full_name }));
  }
}

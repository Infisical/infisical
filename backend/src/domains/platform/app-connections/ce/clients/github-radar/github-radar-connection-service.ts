import { TActorContext } from "@app/domains/lib/actor-context";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TGitHubRadarConnection } from "../../models/providers/github-radar/github-radar-connection-types";
import { listGitHubRadarRepositories } from "./github-radar-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TGitHubRadarConnection>;

export class GithubRadarConnectionService {
  constructor(
    private readonly getAppConnection: TGetAppConnectionFunc,
    private readonly instanceConfigService: TInstanceConfigService
  ) {}

  async listRepositories(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.GitHubRadar, connectionId, actor);

    const repositories = await listGitHubRadarRepositories(appConnection, this.instanceConfigService);

    return repositories.map((repo) => ({ id: repo.id, name: repo.full_name }));
  }
}

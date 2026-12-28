import { TActorContext } from "@app/domains/lib/actor-context";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TGitHubIacConnection } from "../../models/providers/github-iac/github-iac-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { GitHubIacClient } from "./client";

export class GitHubIacLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly instanceConfigService: TInstanceConfigService
  ) {}

  private async client(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TGitHubIacConnection>(
      AppConnectionProvider.GitHubIac,
      connectionId,
      actor
    );
    return new GitHubIacClient(appConnection, this.instanceConfigService);
  }

  async listRepositories(connectionId: string, actor: TActorContext) {
    const repositories = await (await this.client(connectionId, actor)).listRepositories();

    return repositories.map((repo) => ({ id: repo.id, name: repo.full_name }));
  }

  async listBranches(connectionId: string, repository: string, actor: TActorContext) {
    const branches = await (await this.client(connectionId, actor)).listBranches(repository);

    return branches.map((branch) => ({ name: branch.name }));
  }
}

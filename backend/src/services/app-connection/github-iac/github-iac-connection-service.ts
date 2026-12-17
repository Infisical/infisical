import { TActorContext } from "@app/domains/lib/actor-context";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import {
  listGitHubIacBranches,
  listGitHubIacRepositories
} from "@app/services/app-connection/github-iac/github-iac-connection-fns";
import { TGitHubIacConnection } from "@app/services/app-connection/github-iac/github-iac-connection-types";

type TGetAppConnectionFunc = (
  app: AppConnection,
  connectionId: string,
  actor: TActorContext
) => Promise<TGitHubIacConnection>;

export const githubIacConnectionService = (
  getAppConnection: TGetAppConnectionFunc,
  instanceConfigService: TInstanceConfigService
) => {
  const listRepositories = async (connectionId: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.GitHubIac, connectionId, actor);

    const repositories = await listGitHubIacRepositories(appConnection, instanceConfigService);

    return repositories.map((repo) => ({ id: repo.id, name: repo.full_name }));
  };

  const listBranches = async (connectionId: string, repository: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.GitHubIac, connectionId, actor);

    const branches = await listGitHubIacBranches(appConnection, repository, instanceConfigService);

    return branches.map((branch) => ({ name: branch.name }));
  };

  return {
    listBranches,
    listRepositories
  };
};

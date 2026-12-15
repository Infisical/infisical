import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TGitHubConnection } from "../../models/providers/github/github-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { GitHubClient, TGitHubClientDeps } from "./client";

type TListGitHubEnvironmentsDTO = {
  connectionId: string;
  repo: string;
  owner: string;
};

/** What the GitHub connection routes look up, as the actor. */
export class GitHubLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly clientDeps: TGitHubClientDeps
  ) {}

  async listRepositories(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TGitHubConnection>(
      AppConnectionProvider.GitHub,
      connectionId,
      actor
    );

    const repositories = await new GitHubClient(appConnection, this.clientDeps).listRepositories();

    return repositories;
  }

  async listOrganizations(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TGitHubConnection>(
      AppConnectionProvider.GitHub,
      connectionId,
      actor
    );

    const organizations = await new GitHubClient(appConnection, this.clientDeps).listOrganizations();

    return organizations;
  }

  async listEnvironments({ connectionId, repo, owner }: TListGitHubEnvironmentsDTO, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TGitHubConnection>(
      AppConnectionProvider.GitHub,
      connectionId,
      actor
    );

    const environments = await new GitHubClient(appConnection, this.clientDeps).listEnvironments(owner, repo);

    return environments;
  }
}

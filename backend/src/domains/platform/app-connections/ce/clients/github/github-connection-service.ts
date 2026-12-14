import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TGitHubConnection } from "../../models/providers/github/github-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import {
  getGitHubEnvironments,
  getGitHubOrganizations,
  getGitHubRepositories,
  TGitHubAppCredentialResolverDeps
} from "./github-connection-fns";

type TListGitHubEnvironmentsDTO = {
  connectionId: string;
  repo: string;
  owner: string;
};

export class GithubConnectionService {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly gatewayConnectionService: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId" | "withProxy"
    >,
    private readonly gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">,
    private readonly gitHubAppDeps: TGitHubAppCredentialResolverDeps
  ) {}

  async listRepositories(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TGitHubConnection>(
      AppConnectionProvider.GitHub,
      connectionId,
      actor
    );

    const repositories = await getGitHubRepositories(
      appConnection,
      this.gatewayConnectionService,
      this.gatewayRoutingService,
      this.gitHubAppDeps
    );

    return repositories;
  }

  async listOrganizations(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TGitHubConnection>(
      AppConnectionProvider.GitHub,
      connectionId,
      actor
    );

    const organizations = await getGitHubOrganizations(
      appConnection,
      this.gatewayConnectionService,
      this.gatewayRoutingService,
      this.gitHubAppDeps
    );

    return organizations;
  }

  async listEnvironments({ connectionId, repo, owner }: TListGitHubEnvironmentsDTO, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TGitHubConnection>(
      AppConnectionProvider.GitHub,
      connectionId,
      actor
    );

    const environments = await getGitHubEnvironments(
      appConnection,
      this.gatewayConnectionService,
      this.gatewayRoutingService,
      owner,
      repo,
      this.gitHubAppDeps
    );

    return environments;
  }
}

import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TGitHubConnection } from "../../models/providers/github/github-connection-types";
import {
  getGitHubEnvironments,
  getGitHubOrganizations,
  getGitHubRepositories,
  TGitHubAppCredentialResolverDeps
} from "./github-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TGitHubConnection>;

type TListGitHubEnvironmentsDTO = {
  connectionId: string;
  repo: string;
  owner: string;
};

export class GithubConnectionService {
  constructor(
    private readonly getAppConnection: TGetAppConnectionFunc,
    private readonly gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">,
    private readonly gatewayPoolService: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">,
    private readonly gitHubAppDeps: TGitHubAppCredentialResolverDeps
  ) {}

  async listRepositories(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.GitHub, connectionId, actor);

    const repositories = await getGitHubRepositories(
      appConnection,
      this.gatewayV2Service,
      this.gatewayPoolService,
      this.gitHubAppDeps
    );

    return repositories;
  }

  async listOrganizations(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.GitHub, connectionId, actor);

    const organizations = await getGitHubOrganizations(
      appConnection,
      this.gatewayV2Service,
      this.gatewayPoolService,
      this.gitHubAppDeps
    );

    return organizations;
  }

  async listEnvironments({ connectionId, repo, owner }: TListGitHubEnvironmentsDTO, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.GitHub, connectionId, actor);

    const environments = await getGitHubEnvironments(
      appConnection,
      this.gatewayV2Service,
      this.gatewayPoolService,
      owner,
      repo,
      this.gitHubAppDeps
    );

    return environments;
  }
}

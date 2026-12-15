import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import {
  getGitHubEnvironments,
  getGitHubOrganizations,
  getGitHubRepositories,
  TGitHubAppCredentialResolverDeps
} from "@app/services/app-connection/github/github-connection-fns";
import { TGitHubConnection } from "@app/services/app-connection/github/github-connection-types";

type TGetAppConnectionFunc = (
  app: AppConnection,
  connectionId: string,
  actor: TActorContext
) => Promise<TGitHubConnection>;

type TListGitHubEnvironmentsDTO = {
  connectionId: string;
  repo: string;
  owner: string;
};

export const githubConnectionService = (
  getAppConnection: TGetAppConnectionFunc,
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">,
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">,
  gitHubAppDeps: TGitHubAppCredentialResolverDeps
) => {
  const listRepositories = async (connectionId: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.GitHub, connectionId, actor);

    const repositories = await getGitHubRepositories(
      appConnection,
      gatewayConnectionService,
      gatewayRoutingService,
      gitHubAppDeps
    );

    return repositories;
  };

  const listOrganizations = async (connectionId: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.GitHub, connectionId, actor);

    const organizations = await getGitHubOrganizations(
      appConnection,
      gatewayConnectionService,
      gatewayRoutingService,
      gitHubAppDeps
    );

    return organizations;
  };

  const listEnvironments = async ({ connectionId, repo, owner }: TListGitHubEnvironmentsDTO, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.GitHub, connectionId, actor);

    const environments = await getGitHubEnvironments(
      appConnection,
      gatewayConnectionService,
      gatewayRoutingService,
      owner,
      repo,
      gitHubAppDeps
    );

    return environments;
  };

  return {
    listRepositories,
    listOrganizations,
    listEnvironments
  };
};

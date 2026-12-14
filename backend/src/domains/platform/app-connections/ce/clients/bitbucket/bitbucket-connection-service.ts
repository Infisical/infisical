import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  TBitbucketConnection,
  TGetBitbucketEnvironmentsDTO,
  TGetBitbucketRepositoriesDTO
} from "../../models/providers/bitbucket/bitbucket-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import {
  listBitbucketEnvironments,
  listBitbucketRepositories,
  listBitbucketWorkspaces
} from "./bitbucket-connection-fns";

export class BitbucketConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listWorkspaces(connectionId: string, actor: TActorContext, search?: string) {
    const appConnection = await this.getAppConnection<TBitbucketConnection>(
      AppConnectionProvider.Bitbucket,
      connectionId,
      actor
    );
    const workspaces = await listBitbucketWorkspaces(appConnection, search);
    return workspaces;
  }

  async listRepositories(
    { connectionId, workspaceSlug }: TGetBitbucketRepositoriesDTO,
    actor: TActorContext,
    search?: string
  ) {
    const appConnection = await this.getAppConnection<TBitbucketConnection>(
      AppConnectionProvider.Bitbucket,
      connectionId,
      actor
    );
    const repositories = await listBitbucketRepositories(appConnection, workspaceSlug, search);
    return repositories;
  }

  async listEnvironments(
    { connectionId, workspaceSlug, repositorySlug }: TGetBitbucketEnvironmentsDTO,
    actor: TActorContext
  ) {
    const appConnection = await this.getAppConnection<TBitbucketConnection>(
      AppConnectionProvider.Bitbucket,
      connectionId,
      actor
    );
    const environments = await listBitbucketEnvironments(appConnection, workspaceSlug, repositorySlug);
    return environments;
  }
}

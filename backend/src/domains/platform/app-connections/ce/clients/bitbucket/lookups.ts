import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  TBitbucketConnection,
  TGetBitbucketEnvironmentsDTO,
  TGetBitbucketRepositoriesDTO
} from "../../models/providers/bitbucket/bitbucket-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { BitbucketClient } from "./client";

/** What the Bitbucket connection routes look up, as the actor. */
export class BitbucketLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listWorkspaces(connectionId: string, actor: TActorContext, search?: string) {
    const appConnection = await this.getAppConnection<TBitbucketConnection>(
      AppConnectionProvider.Bitbucket,
      connectionId,
      actor
    );
    const workspaces = await new BitbucketClient(appConnection).listWorkspaces(search);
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
    const repositories = await new BitbucketClient(appConnection).listRepositories(workspaceSlug, search);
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
    const environments = await new BitbucketClient(appConnection).listEnvironments(workspaceSlug, repositorySlug);
    return environments;
  }
}

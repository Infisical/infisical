import { TActorContext } from "@app/domains/lib/actor-context";
import { RateLimitError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TGitLabConnection } from "../../models/providers/gitlab/gitlab-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { GitLabClient, TGitLabClientDeps } from "./client";

/** What the GitLab connection routes look up, as the actor. */
export class GitLabLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly clientDeps: TGitLabClientDeps
  ) {}

  async listProjects(connectionId: string, actor: TActorContext, search?: string, limit?: number) {
    try {
      const appConnection = await this.getAppConnection<TGitLabConnection>(
        AppConnectionProvider.GitLab,
        connectionId,
        actor
      );
      const projects = await new GitLabClient(appConnection, this.clientDeps).listProjects({ search, limit });
      return projects;
    } catch (error) {
      logger.error(error, `Failed to establish connection with GitLab for app ${connectionId}`);
      if (error instanceof RateLimitError) throw error;
      return [];
    }
  }

  async listGroups(connectionId: string, actor: TActorContext, search?: string, limit?: number) {
    try {
      const appConnection = await this.getAppConnection<TGitLabConnection>(
        AppConnectionProvider.GitLab,
        connectionId,
        actor
      );
      const groups = await new GitLabClient(appConnection, this.clientDeps).listGroups({ search, limit });
      return groups;
    } catch (error) {
      logger.error(error, `Failed to establish connection with GitLab for app ${connectionId}`);
      if (error instanceof RateLimitError) throw error;
      return [];
    }
  }

  async listGroupServiceAccounts(connectionId: string, groupId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TGitLabConnection>(
      AppConnectionProvider.GitLab,
      connectionId,
      actor
    );

    return new GitLabClient(appConnection, this.clientDeps).listGroupServiceAccounts(groupId);
  }
}

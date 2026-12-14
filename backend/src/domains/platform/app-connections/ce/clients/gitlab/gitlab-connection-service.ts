import { TActorContext } from "@app/domains/lib/actor-context";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { RateLimitError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TGitLabConnection } from "../../models/providers/gitlab/gitlab-connection-types";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";
import { listGitLabGroups, listGitLabGroupServiceAccounts, listGitLabProjects } from "./gitlab-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TGitLabConnection>;

export class GitlabConnectionService {
  constructor(
    private readonly getAppConnection: TGetAppConnectionFunc,
    private readonly connectionAccessService: TRefreshedCredentialsWriter,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly instanceConfigService: TInstanceConfigService
  ) {}

  async listProjects(connectionId: string, actor: TActorContext, search?: string, limit?: number) {
    try {
      const appConnection = await this.getAppConnection(AppConnectionProvider.GitLab, connectionId, actor);
      const projects = await listGitLabProjects({
        appConnection,
        connectionAccessService: this.connectionAccessService,
        kmsDataKeyService: this.kmsDataKeyService,
        instanceConfigService: this.instanceConfigService,
        search,
        limit
      });
      return projects;
    } catch (error) {
      logger.error(error, `Failed to establish connection with GitLab for app ${connectionId}`);
      if (error instanceof RateLimitError) throw error;
      return [];
    }
  }

  async listGroups(connectionId: string, actor: TActorContext, search?: string, limit?: number) {
    try {
      const appConnection = await this.getAppConnection(AppConnectionProvider.GitLab, connectionId, actor);
      const groups = await listGitLabGroups({
        appConnection,
        connectionAccessService: this.connectionAccessService,
        kmsDataKeyService: this.kmsDataKeyService,
        instanceConfigService: this.instanceConfigService,
        search,
        limit
      });
      return groups;
    } catch (error) {
      logger.error(error, `Failed to establish connection with GitLab for app ${connectionId}`);
      if (error instanceof RateLimitError) throw error;
      return [];
    }
  }

  async listGroupServiceAccounts(connectionId: string, groupId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.GitLab, connectionId, actor);

    return listGitLabGroupServiceAccounts({
      appConnection,
      connectionAccessService: this.connectionAccessService,
      kmsDataKeyService: this.kmsDataKeyService,
      instanceConfigService: this.instanceConfigService,
      groupId
    });
  }
}

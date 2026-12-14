import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TExternalInfisicalConnection } from "../../models/providers/external-infisical/external-infisical-connection-types";
import {
  getEnvironmentFolderTree as getRemoteEnvironmentFolderTree,
  listExternalInfisicalProjects as listRemoteProjects,
  TRemoteEnvironmentFolderTree,
  TRemoteProject
} from "./external-infisical-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TExternalInfisicalConnection>;

export class ExternalInfisicalConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listProjects(connectionId: string, actor: TActorContext): Promise<TRemoteProject[]> {
    const appConnection = await this.getAppConnection(AppConnectionProvider.ExternalInfisical, connectionId, actor);
    return listRemoteProjects(appConnection);
  }

  async getEnvironmentFolderTree(
    connectionId: string,
    projectId: string,
    actor: TActorContext
  ): Promise<TRemoteEnvironmentFolderTree> {
    const appConnection = await this.getAppConnection(AppConnectionProvider.ExternalInfisical, connectionId, actor);
    return getRemoteEnvironmentFolderTree(appConnection, projectId);
  }
}

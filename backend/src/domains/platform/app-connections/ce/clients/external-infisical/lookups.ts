import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TExternalInfisicalConnection } from "../../models/providers/external-infisical/external-infisical-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { ExternalInfisicalClient, TRemoteEnvironmentFolderTree, TRemoteProject } from "./client";

/** What the Infisical (external instance) connection routes look up, as the actor. */
export class ExternalInfisicalLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listProjects(connectionId: string, actor: TActorContext): Promise<TRemoteProject[]> {
    const appConnection = await this.getAppConnection<TExternalInfisicalConnection>(
      AppConnectionProvider.ExternalInfisical,
      connectionId,
      actor
    );
    return new ExternalInfisicalClient(appConnection).listProjects();
  }

  async getEnvironmentFolderTree(
    connectionId: string,
    projectId: string,
    actor: TActorContext
  ): Promise<TRemoteEnvironmentFolderTree> {
    const appConnection = await this.getAppConnection<TExternalInfisicalConnection>(
      AppConnectionProvider.ExternalInfisical,
      connectionId,
      actor
    );
    return new ExternalInfisicalClient(appConnection).getEnvironmentFolderTree(projectId);
  }
}

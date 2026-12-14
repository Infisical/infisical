import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  TNorthflankConnection,
  TNorthflankSecretGroup
} from "../../models/providers/northflank/northflank-connection-types";
import {
  listNorthflankProjects as getNorthflankProjects,
  listSecretGroups as getNorthflankSecretGroups
} from "./northflank-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TNorthflankConnection>;

export class NorthflankConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Northflank, connectionId, actor);
    try {
      const projects = await getNorthflankProjects(appConnection);

      return projects;
    } catch (error) {
      logger.error(
        { error, connectionId, actor: actor.principal.type },
        "Failed to establish connection with Northflank"
      );
      return [];
    }
  }

  async listSecretGroups(
    connectionId: string,
    projectId: string,
    actor: TActorContext
  ): Promise<TNorthflankSecretGroup[]> {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Northflank, connectionId, actor);
    try {
      const secretGroups = await getNorthflankSecretGroups(appConnection, projectId);

      return secretGroups;
    } catch (error) {
      logger.error(
        { error, connectionId, projectId, actor: actor.principal.type },
        "Failed to list Northflank secret groups"
      );
      return [];
    }
  }
}

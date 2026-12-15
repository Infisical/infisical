import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  TNorthflankConnection,
  TNorthflankSecretGroup
} from "../../models/providers/northflank/northflank-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { NorthflankClient } from "./client";

/** What the Northflank connection routes look up, as the actor. */
export class NorthflankLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TNorthflankConnection>(
      AppConnectionProvider.Northflank,
      connectionId,
      actor
    );
    try {
      const projects = await new NorthflankClient(appConnection).listProjects();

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
    const appConnection = await this.getAppConnection<TNorthflankConnection>(
      AppConnectionProvider.Northflank,
      connectionId,
      actor
    );
    try {
      const secretGroups = await new NorthflankClient(appConnection).listSecretGroups(projectId);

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

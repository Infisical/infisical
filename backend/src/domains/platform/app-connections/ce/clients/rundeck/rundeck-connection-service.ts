import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TRundeckConnection } from "../../models/providers/rundeck/rundeck-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listRundeckProjects } from "./rundeck-connection-fns";

export class RundeckConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TRundeckConnection>(
      AppConnectionProvider.Rundeck,
      connectionId,
      actor
    );
    try {
      const projects = await listRundeckProjects(appConnection);

      return projects;
    } catch (error) {
      logger.error(error, "Failed to establish connection with Rundeck");
      return [];
    }
  }
}

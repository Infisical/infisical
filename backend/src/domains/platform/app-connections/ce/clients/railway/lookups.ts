import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TRailwayConnection } from "../../models/providers/railway/railway-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { RailwayClient } from "./client";

/** What the Railway connection routes look up, as the actor. */
export class RailwayLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TRailwayConnection>(
      AppConnectionProvider.Railway,
      connectionId,
      actor
    );
    try {
      const projects = await new RailwayClient(appConnection).listProjects();

      return projects;
    } catch (error) {
      logger.error(error, "Failed to establish connection with Railway");
      return [];
    }
  }
}

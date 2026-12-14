import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TRailwayConnection } from "../../models/providers/railway/railway-connection-types";
import { listRailwayProjects as getRailwayProjects } from "./railway-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TRailwayConnection>;

export class RailwayConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Railway, connectionId, actor);
    try {
      const projects = await getRailwayProjects(appConnection);

      return projects;
    } catch (error) {
      logger.error(error, "Failed to establish connection with Railway");
      return [];
    }
  }
}

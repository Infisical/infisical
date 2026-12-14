import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TVercelConnection } from "../../models/providers/vercel/vercel-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listVercelProjects as getVercelProjects } from "./vercel-connection-fns";

export class VercelConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listProjects(connectionId: string, actor: TActorContext, projectSearch?: string) {
    const appConnection = await this.getAppConnection<TVercelConnection>(
      AppConnectionProvider.Vercel,
      connectionId,
      actor
    );
    try {
      const projects = await getVercelProjects(appConnection, projectSearch);
      return projects;
    } catch (error) {
      logger.error(error, "Failed to establish connection with Vercel");
      return [];
    }
  }
}

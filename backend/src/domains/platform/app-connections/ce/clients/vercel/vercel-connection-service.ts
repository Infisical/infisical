import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TVercelConnection } from "../../models/providers/vercel/vercel-connection-types";
import { listVercelProjects as getVercelProjects } from "./vercel-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TVercelConnection>;

export class VercelConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listProjects(connectionId: string, actor: TActorContext, projectSearch?: string) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Vercel, connectionId, actor);
    try {
      const projects = await getVercelProjects(appConnection, projectSearch);
      return projects;
    } catch (error) {
      logger.error(error, "Failed to establish connection with Vercel");
      return [];
    }
  }
}

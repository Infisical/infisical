import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TOnaConnection } from "../../models/providers/ona/ona-connection-types";
import { listOnaProjects } from "./ona-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TOnaConnection>;

export class OnaConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Ona, connectionId, actor);
    try {
      return await listOnaProjects(appConnection);
    } catch (error) {
      logger.error(error, "Failed to establish connection with Ona");
      return [];
    }
  }
}

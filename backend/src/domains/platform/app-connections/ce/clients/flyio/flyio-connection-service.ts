import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TFlyioConnection } from "../../models/providers/flyio/flyio-connection-types";
import { listFlyioApps } from "./flyio-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TFlyioConnection>;

export class FlyioConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listApps(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Flyio, connectionId, actor);

    try {
      const apps = await listFlyioApps(appConnection);
      return apps;
    } catch (error) {
      logger.error(error, "Failed to establish connection with fly.io");
      return [];
    }
  }
}

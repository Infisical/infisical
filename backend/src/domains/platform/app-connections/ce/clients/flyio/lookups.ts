import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TFlyioConnection } from "../../models/providers/flyio/flyio-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { FlyioClient } from "./client";

/** What the Fly.io connection routes look up, as the actor. */
export class FlyioLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listApps(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TFlyioConnection>(
      AppConnectionProvider.Flyio,
      connectionId,
      actor
    );

    try {
      const apps = await new FlyioClient(appConnection).listApps();
      return apps;
    } catch (error) {
      logger.error(error, "Failed to establish connection with fly.io");
      return [];
    }
  }
}

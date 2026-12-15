import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TDigitalOceanConnection } from "../../models/providers/digital-ocean/digital-ocean-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { DigitalOceanClient } from "./client";

/** What the Digital Ocean connection routes look up, as the actor. */
export class DigitalOceanLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listApps(connectionId: string, actor: TActorContext) {
    const connection = await this.getAppConnection<TDigitalOceanConnection>(
      AppConnectionProvider.DigitalOcean,
      connectionId,
      actor
    );
    try {
      const apps = await new DigitalOceanClient(connection).getApps();
      return apps;
    } catch (error) {
      logger.error(error, "Failed to list apps on Digital Ocean");
      return [];
    }
  }
}

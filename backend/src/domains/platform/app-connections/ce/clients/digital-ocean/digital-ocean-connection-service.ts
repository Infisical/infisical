import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TDigitalOceanConnection } from "../../models/providers/digital-ocean/digital-ocean-connection-types";
import { DigitalOceanAppPlatformPublicAPI } from "./digital-ocean-connection-public-client";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TDigitalOceanConnection>;

export class DigitalOceanAppPlatformConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listApps(connectionId: string, actor: TActorContext) {
    const connection = await this.getAppConnection(AppConnectionProvider.DigitalOcean, connectionId, actor);
    try {
      const apps = await DigitalOceanAppPlatformPublicAPI.getApps(connection);
      return apps;
    } catch (error) {
      logger.error(error, "Failed to list apps on Digital Ocean");
      return [];
    }
  }
}

import { TActorContext } from "@app/domains/lib/actor-context";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { THerokuConnection } from "../../models/providers/heroku/heroku-connection-types";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";
import { listHerokuApps as getHerokuApps } from "./heroku-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<THerokuConnection>;

export class HerokuConnectionService {
  constructor(
    private readonly getAppConnection: TGetAppConnectionFunc,
    private readonly connectionAccessService: TRefreshedCredentialsWriter,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly instanceConfigService: TInstanceConfigService
  ) {}

  async listApps(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Heroku, connectionId, actor);
    try {
      const apps = await getHerokuApps({
        appConnection,
        connectionAccessService: this.connectionAccessService,
        kmsDataKeyService: this.kmsDataKeyService,
        instanceConfigService: this.instanceConfigService
      });
      return apps;
    } catch (error) {
      logger.error(error, `Failed to establish connection with Heroku for app ${connectionId}`);
      return [];
    }
  }
}

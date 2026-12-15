import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { THerokuConnection } from "../../models/providers/heroku/heroku-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { HerokuClient, THerokuClientDeps } from "./client";

/** What the Heroku connection routes look up, as the actor. */
export class HerokuLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly deps: THerokuClientDeps
  ) {}

  async listApps(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<THerokuConnection>(
      AppConnectionProvider.Heroku,
      connectionId,
      actor
    );
    try {
      const apps = await new HerokuClient(appConnection, this.deps).listApps();
      return apps;
    } catch (error) {
      logger.error(error, `Failed to establish connection with Heroku for app ${connectionId}`);
      return [];
    }
  }
}

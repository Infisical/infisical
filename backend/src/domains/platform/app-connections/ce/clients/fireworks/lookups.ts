import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TFireworksConnection } from "../../models/providers/fireworks/fireworks-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { FireworksClient } from "./client";

/** What the Fireworks connection routes look up, as the actor. */
export class FireworksLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listServiceAccounts(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TFireworksConnection>(
      AppConnectionProvider.Fireworks,
      connectionId,
      actor
    );
    try {
      const users = await new FireworksClient(appConnection).listUsers();
      return users ?? [];
    } catch (error) {
      logger.error(error, "Failed to list Fireworks service accounts");
      return [];
    }
  }
}

import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TFireworksConnection } from "../../models/providers/fireworks/fireworks-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listFireworksUsers } from "./fireworks-connection-fns";

export class FireworksConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listServiceAccounts(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TFireworksConnection>(
      AppConnectionProvider.Fireworks,
      connectionId,
      actor
    );
    try {
      const users = await listFireworksUsers(appConnection);
      return users ?? [];
    } catch (error) {
      logger.error(error, "Failed to list Fireworks service accounts");
      return [];
    }
  }
}

import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TOnePassConnection } from "../../models/providers/1password/1password-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { OnePassClient } from "./client";

/** What the 1Password connection routes look up, as the actor. */
export class OnePassLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listVaults(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TOnePassConnection>(
      AppConnectionProvider.OnePass,
      connectionId,
      actor
    );

    try {
      const vaults = await new OnePassClient(appConnection).listVaults();
      return vaults;
    } catch (error) {
      logger.error(error, "Failed to establish connection with 1Password");
      return [];
    }
  }
}

import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TChecklyConnection } from "../../models/providers/checkly/checkly-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { ChecklyClient } from "./client";

/** What the Checkly connection routes look up, as the actor. */
export class ChecklyLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listAccounts(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TChecklyConnection>(
      AppConnectionProvider.Checkly,
      connectionId,
      actor
    );
    try {
      const accounts = await new ChecklyClient(appConnection).listAccounts();
      return accounts!;
    } catch (error) {
      logger.error(error, "Failed to list accounts on Checkly");
      return [];
    }
  }

  async listGroups(connectionId: string, accountId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TChecklyConnection>(
      AppConnectionProvider.Checkly,
      connectionId,
      actor
    );
    try {
      const groups = await new ChecklyClient(appConnection).listCheckGroups(accountId);
      return groups!;
    } catch (error) {
      logger.error(error, "Failed to list accounts on Checkly");
      return [];
    }
  }
}

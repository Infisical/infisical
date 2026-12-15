import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TKeeperConnection } from "../../models/providers/keeper/keeper-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { KeeperClient } from "./client";
import { KeeperCommandError } from "./errors";

/** What the Keeper connection routes look up, as the actor. */
export class KeeperLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listSharedFolders(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TKeeperConnection>(
      AppConnectionProvider.Keeper,
      connectionId,
      actor
    );

    try {
      const sharedFolders = await new KeeperClient(appConnection).listSharedFolders();
      return sharedFolders;
    } catch (error) {
      if (error instanceof KeeperCommandError) {
        throw new RuleViolationError({ message: `Unable to list Keeper shared folders: ${error.message}` });
      }

      throw error;
    }
  }
}

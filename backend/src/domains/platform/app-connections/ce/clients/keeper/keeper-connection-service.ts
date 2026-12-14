import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TKeeperConnection } from "../../models/providers/keeper/keeper-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { KeeperCommandError, listKeeperSharedFolders } from "./keeper-connection-fns";

export class KeeperConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listSharedFolders(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TKeeperConnection>(
      AppConnectionProvider.Keeper,
      connectionId,
      actor
    );

    try {
      const sharedFolders = await listKeeperSharedFolders(appConnection);
      return sharedFolders;
    } catch (error) {
      if (error instanceof KeeperCommandError) {
        throw new RuleViolationError({ message: `Unable to list Keeper shared folders: ${error.message}` });
      }

      throw error;
    }
  }
}

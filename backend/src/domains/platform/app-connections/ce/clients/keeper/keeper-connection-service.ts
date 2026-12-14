import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TKeeperConnection } from "../../models/providers/keeper/keeper-connection-types";
import { KeeperCommandError, listKeeperSharedFolders } from "./keeper-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TKeeperConnection>;

export class KeeperConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listSharedFolders(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Keeper, connectionId, actor);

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

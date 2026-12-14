import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TChecklyConnection } from "../../models/providers/checkly/checkly-connection-types";
import { ChecklyPublicAPI } from "./checkly-connection-public-client";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TChecklyConnection>;

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export class ChecklyConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listAccounts(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Checkly, connectionId, actor);
    try {
      const accounts = await ChecklyPublicAPI.getChecklyAccounts(appConnection);
      return accounts!;
    } catch (error) {
      logger.error(error, "Failed to list accounts on Checkly");
      return [];
    }
  }

  async listGroups(connectionId: string, accountId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Checkly, connectionId, actor);
    try {
      const groups = await ChecklyPublicAPI.getCheckGroups(appConnection, accountId);
      return groups!;
    } catch (error) {
      logger.error(error, "Failed to list accounts on Checkly");
      return [];
    }
  }
}

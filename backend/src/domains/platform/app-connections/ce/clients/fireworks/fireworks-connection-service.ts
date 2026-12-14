import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TFireworksConnection } from "../../models/providers/fireworks/fireworks-connection-types";
import { listFireworksUsers } from "./fireworks-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TFireworksConnection>;

export class FireworksConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listServiceAccounts(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Fireworks, connectionId, actor);
    try {
      const users = await listFireworksUsers(appConnection);
      return users ?? [];
    } catch (error) {
      logger.error(error, "Failed to list Fireworks service accounts");
      return [];
    }
  }
}

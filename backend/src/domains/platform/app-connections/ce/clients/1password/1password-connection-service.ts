import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TOnePassConnection } from "../../models/providers/1password/1password-connection-types";
import { listOnePassVaults } from "./1password-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TOnePassConnection>;

export class OnePassConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listVaults(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.OnePass, connectionId, actor);

    try {
      const vaults = await listOnePassVaults(appConnection);
      return vaults;
    } catch (error) {
      logger.error(error, "Failed to establish connection with 1Password");
      return [];
    }
  }
}

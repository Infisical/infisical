import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TNetlifyConnection } from "../../models/providers/netlify/netlify-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { NetlifyPublicAPI } from "./netlify-connection-public-client";

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export class NetlifyConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listAccounts(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TNetlifyConnection>(
      AppConnectionProvider.Netlify,
      connectionId,
      actor
    );
    try {
      const accounts = await NetlifyPublicAPI.getNetlifyAccounts(appConnection);
      return accounts;
    } catch (error) {
      logger.error(error, "Failed to list accounts on Netlify");
      return [];
    }
  }

  async listSites(connectionId: string, actor: TActorContext, accountId: string) {
    const appConnection = await this.getAppConnection<TNetlifyConnection>(
      AppConnectionProvider.Netlify,
      connectionId,
      actor
    );
    try {
      const sites = await NetlifyPublicAPI.getSites(appConnection, accountId);
      return sites;
    } catch (error) {
      logger.error(error, "Failed to list sites on Netlify");
      return [];
    }
  }
}

import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TSalesforceConnection } from "../../models/providers/salesforce/salesforce-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { SalesforceClient } from "./client";

/** What the Salesforce connection routes look up, as the actor. */
export class SalesforceLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listOauthApps(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TSalesforceConnection>(
      AppConnectionProvider.Salesforce,
      connectionId,
      actor
    );

    const apps = await new SalesforceClient(appConnection).listOauthApps();

    return apps;
  }
}

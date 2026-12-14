import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TSalesforceConnection } from "../../models/providers/salesforce/salesforce-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listSalesforceConnectionOauthApps } from "./salesforce-connection-fns";

export class SalesforceConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listOauthApps(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TSalesforceConnection>(
      AppConnectionProvider.Salesforce,
      connectionId,
      actor
    );

    const apps = await listSalesforceConnectionOauthApps(appConnection);

    return apps;
  }
}

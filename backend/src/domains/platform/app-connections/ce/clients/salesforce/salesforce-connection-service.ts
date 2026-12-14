import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TSalesforceConnection } from "../../models/providers/salesforce/salesforce-connection-types";
import { listSalesforceConnectionOauthApps } from "./salesforce-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TSalesforceConnection>;

export class SalesforceConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listOauthApps(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Salesforce, connectionId, actor);

    const apps = await listSalesforceConnectionOauthApps(appConnection);

    return apps;
  }
}

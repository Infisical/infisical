import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TOktaConnection } from "../../models/providers/okta/okta-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listOktaApps } from "./okta-connection-fns";

export class OktaConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listApps(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TOktaConnection>(AppConnectionProvider.Okta, connectionId, actor);
    const apps = await listOktaApps(appConnection);
    return apps;
  }
}

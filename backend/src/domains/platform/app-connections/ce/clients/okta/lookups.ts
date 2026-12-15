import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TOktaConnection } from "../../models/providers/okta/okta-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { OktaClient } from "./client";

/** What the Okta connection routes look up, as the actor. */
export class OktaLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listApps(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TOktaConnection>(AppConnectionProvider.Okta, connectionId, actor);
    const apps = await new OktaClient(appConnection).listApps();
    return apps;
  }
}

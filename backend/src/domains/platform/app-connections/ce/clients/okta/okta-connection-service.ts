import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TOktaConnection } from "../../models/providers/okta/okta-connection-types";
import { listOktaApps } from "./okta-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TOktaConnection>;

export class OktaConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listApps(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Okta, connectionId, actor);
    const apps = await listOktaApps(appConnection);
    return apps;
  }
}

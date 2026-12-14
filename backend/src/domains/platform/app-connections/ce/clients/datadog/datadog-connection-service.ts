import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TDatadogConnection } from "../../models/providers/datadog/datadog-connection-types";
import { listDatadogServiceAccounts } from "./datadog-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TDatadogConnection>;

export class DatadogConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listServiceAccounts(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Datadog, connectionId, actor);
    return listDatadogServiceAccounts(appConnection);
  }
}

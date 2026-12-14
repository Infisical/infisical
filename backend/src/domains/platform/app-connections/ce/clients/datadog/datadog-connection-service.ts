import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TDatadogConnection } from "../../models/providers/datadog/datadog-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listDatadogServiceAccounts } from "./datadog-connection-fns";

export class DatadogConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listServiceAccounts(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TDatadogConnection>(
      AppConnectionProvider.Datadog,
      connectionId,
      actor
    );
    return listDatadogServiceAccounts(appConnection);
  }
}

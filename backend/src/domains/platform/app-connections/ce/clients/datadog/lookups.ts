import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TDatadogConnection } from "../../models/providers/datadog/datadog-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { DatadogClient } from "./client";

/** What the Datadog connection routes look up, as the actor. */
export class DatadogLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listServiceAccounts(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TDatadogConnection>(
      AppConnectionProvider.Datadog,
      connectionId,
      actor
    );
    return new DatadogClient(appConnection).listServiceAccounts();
  }
}

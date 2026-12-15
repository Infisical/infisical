import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TUltraDNSConnection } from "../../models/providers/ultradns/ultradns-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { UltraDnsClient } from "./client";

/** What the UltraDNS connection routes look up, as the actor. */
export class UltraDnsLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listZones(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TUltraDNSConnection>(
      AppConnectionProvider.UltraDNS,
      connectionId,
      actor
    );
    return new UltraDnsClient(appConnection).listZones();
  }
}

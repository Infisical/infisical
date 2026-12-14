import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TUltraDNSConnection } from "../../models/providers/ultradns/ultradns-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listUltraDNSZones } from "./ultradns-connection-fns";

export class UltraDNSConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listZones(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TUltraDNSConnection>(
      AppConnectionProvider.UltraDNS,
      connectionId,
      actor
    );
    return listUltraDNSZones(appConnection);
  }
}

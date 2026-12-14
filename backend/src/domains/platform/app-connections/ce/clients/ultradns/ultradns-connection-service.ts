import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TUltraDNSConnection } from "../../models/providers/ultradns/ultradns-connection-types";
import { listUltraDNSZones } from "./ultradns-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TUltraDNSConnection>;

export class UltraDNSConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listZones(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.UltraDNS, connectionId, actor);
    return listUltraDNSZones(appConnection);
  }
}

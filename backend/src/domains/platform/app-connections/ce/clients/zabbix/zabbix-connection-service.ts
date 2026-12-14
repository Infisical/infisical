import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TZabbixConnection } from "../../models/providers/zabbix/zabbix-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listZabbixHosts } from "./zabbix-connection-fns";

export class ZabbixConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listHosts(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TZabbixConnection>(
      AppConnectionProvider.Zabbix,
      connectionId,
      actor
    );

    try {
      const hosts = await listZabbixHosts(appConnection);
      return hosts;
    } catch (error) {
      logger.error(error, "Failed to establish connection with zabbix");
      return [];
    }
  }
}

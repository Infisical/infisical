import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  TPowerDnsConnection,
  TPowerDnsConnectionConfig
} from "../../models/providers/powerdns/powerdns-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { PowerDnsClient } from "./client";

/** What the PowerDNS connection routes look up, as the actor. */
export class PowerDnsLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly gatewayConnectionService?: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId" | "withProxy"
    >,
    private readonly gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
  ) {}

  async listZones(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TPowerDnsConnection>(
      AppConnectionProvider.PowerDns,
      connectionId,
      actor
    );

    return new PowerDnsClient({ ...appConnection, orgId: actor.org.id } as TPowerDnsConnectionConfig, {
      gatewayConnectionService: this.gatewayConnectionService,
      gatewayRoutingService: this.gatewayRoutingService
    }).listZones();
  }
}

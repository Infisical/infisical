import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TCoolifyConnection } from "../../models/providers/coolify/coolify-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { CoolifyClient } from "./client";

/** What the Coolify connection routes look up, as the actor. */
export class CoolifyLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly gatewayConnectionService: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId" | "withProxy"
    >,
    private readonly gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
  ) {}

  async listResources(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TCoolifyConnection>(
      AppConnectionProvider.Coolify,
      connectionId,
      actor
    );

    return new CoolifyClient(appConnection, {
      gatewayConnectionService: this.gatewayConnectionService,
      gatewayRoutingService: this.gatewayRoutingService
    }).listResources();
  }
}

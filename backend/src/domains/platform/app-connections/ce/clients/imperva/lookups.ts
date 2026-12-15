import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TImpervaConnection } from "../../models/providers/imperva/imperva-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { ImpervaClient } from "./client";

/** What the Imperva connection routes look up, as the actor. */
export class ImpervaLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly gatewayConnectionService: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId" | "withProxy"
    >,
    private readonly gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
  ) {}

  async listSites(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TImpervaConnection>(
      AppConnectionProvider.Imperva,
      connectionId,
      actor
    );

    const gatewayId = await this.gatewayRoutingService.resolveEffectiveGatewayId({
      gatewayId: appConnection.gatewayId,
      gatewayPoolId: appConnection.gatewayPoolId
    });

    return new ImpervaClient(
      { gatewayId, credentials: appConnection.credentials },
      this.gatewayConnectionService
    ).listSites();
  }
}

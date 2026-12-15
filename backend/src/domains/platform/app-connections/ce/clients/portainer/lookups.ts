import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TPortainerConnection } from "../../models/providers/portainer/portainer-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { PortainerClient } from "./client";

/** What the Portainer connection routes look up, as the actor. */
export class PortainerLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly gatewayConnectionService?: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId" | "withProxy"
    >,
    private readonly gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
  ) {}

  async listEnvironments(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TPortainerConnection>(
      AppConnectionProvider.Portainer,
      connectionId,
      actor
    );

    return new PortainerClient(appConnection, {
      gatewayConnectionService: this.gatewayConnectionService,
      gatewayRoutingService: this.gatewayRoutingService
    }).listEnvironments();
  }

  async listStacks(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TPortainerConnection>(
      AppConnectionProvider.Portainer,
      connectionId,
      actor
    );

    return new PortainerClient(appConnection, {
      gatewayConnectionService: this.gatewayConnectionService,
      gatewayRoutingService: this.gatewayRoutingService
    }).listStacks();
  }
}

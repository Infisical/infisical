import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TKempLoadMasterConnection } from "../../models/providers/kemp-loadmaster/kemp-loadmaster-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { KempLoadMasterClient } from "./client";

/** What the Kemp LoadMaster connection routes look up, as the actor. */
export class KempLoadMasterLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly gatewayConnectionService: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId" | "withProxy"
    >,
    private readonly gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
  ) {}

  async listVirtualServices(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TKempLoadMasterConnection>(
      AppConnectionProvider.KempLoadMaster,
      connectionId,
      actor
    );

    const gatewayId = await this.gatewayRoutingService.resolveEffectiveGatewayId({
      gatewayId: appConnection.gatewayId,
      gatewayPoolId: appConnection.gatewayPoolId
    });

    const virtualServices = await new KempLoadMasterClient(
      { gatewayId, credentials: appConnection.credentials },
      this.gatewayConnectionService
    ).listVirtualServices();

    return virtualServices;
  }
}

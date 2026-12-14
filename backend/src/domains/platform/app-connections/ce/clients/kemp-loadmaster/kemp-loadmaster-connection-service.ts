import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TKempLoadMasterConnection } from "../../models/providers/kemp-loadmaster/kemp-loadmaster-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listKempVirtualServices } from "./kemp-loadmaster-connection-fns";

export class KempLoadMasterConnectionService {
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

    const virtualServices = await listKempVirtualServices(
      { gatewayId, credentials: appConnection.credentials },
      this.gatewayConnectionService
    );

    return virtualServices;
  }
}

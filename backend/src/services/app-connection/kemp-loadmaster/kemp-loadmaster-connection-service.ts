import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";

import { listKempVirtualServices } from "./kemp-loadmaster-connection-fns";
import { TKempLoadMasterConnection } from "./kemp-loadmaster-connection-types";

type TGetAppConnectionFunc = (
  app: AppConnection,
  connectionId: string,
  actor: TActorContext
) => Promise<TKempLoadMasterConnection>;

export const kempLoadMasterConnectionService = (
  getAppConnection: TGetAppConnectionFunc,
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">,
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
) => {
  const listVirtualServices = async (connectionId: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.KempLoadMaster, connectionId, actor);

    const gatewayId = await gatewayRoutingService.resolveEffectiveGatewayId({
      gatewayId: appConnection.gatewayId,
      gatewayPoolId: appConnection.gatewayPoolId
    });

    const virtualServices = await listKempVirtualServices(
      { gatewayId, credentials: appConnection.credentials },
      gatewayConnectionService
    );

    return virtualServices;
  };

  return {
    listVirtualServices
  };
};

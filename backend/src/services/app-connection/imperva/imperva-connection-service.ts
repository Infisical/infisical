import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";

import { listImpervaSites } from "./imperva-connection-fns";
import { TImpervaConnection } from "./imperva-connection-types";

type TGetAppConnectionFunc = (
  app: AppConnection,
  connectionId: string,
  actor: TActorContext
) => Promise<TImpervaConnection>;

export const impervaConnectionService = (
  getAppConnection: TGetAppConnectionFunc,
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">,
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
) => {
  const listSites = async (connectionId: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.Imperva, connectionId, actor);

    const gatewayId = await gatewayRoutingService.resolveEffectiveGatewayId({
      gatewayId: appConnection.gatewayId,
      gatewayPoolId: appConnection.gatewayPoolId
    });

    return listImpervaSites({ gatewayId, credentials: appConnection.credentials }, gatewayConnectionService);
  };

  return {
    listSites
  };
};

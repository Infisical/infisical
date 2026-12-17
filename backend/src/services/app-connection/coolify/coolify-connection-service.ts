import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

import { AppConnection } from "../app-connection-enums";
import { listCoolifyResources } from "./coolify-connection-fns";
import { TCoolifyConnection } from "./coolify-connection-types";

type TGetAppConnectionFunc = (
  app: AppConnection,
  connectionId: string,
  actor: TActorContext
) => Promise<TCoolifyConnection>;

export const coolifyConnectionService = (
  getAppConnection: TGetAppConnectionFunc,
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">,
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
) => {
  const listResources = async (connectionId: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.Coolify, connectionId, actor);

    return listCoolifyResources(appConnection, gatewayConnectionService, gatewayRoutingService);
  };

  return {
    listResources
  };
};

import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

import { AppConnection } from "../app-connection-enums";
import { listPortainerEnvironments, listPortainerStacks } from "./portainer-connection-fns";
import { TPortainerConnection } from "./portainer-connection-types";

type TGetAppConnectionFunc = (
  app: AppConnection,
  connectionId: string,
  actor: TActorContext
) => Promise<TPortainerConnection>;

export const portainerConnectionService = (
  getAppConnection: TGetAppConnectionFunc,
  gatewayConnectionService?: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">,
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
) => {
  const listEnvironments = async (connectionId: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.Portainer, connectionId, actor);

    return listPortainerEnvironments(appConnection, { gatewayConnectionService, gatewayRoutingService });
  };

  const listStacks = async (connectionId: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.Portainer, connectionId, actor);

    return listPortainerStacks(appConnection, { gatewayConnectionService, gatewayRoutingService });
  };

  return {
    listEnvironments,
    listStacks
  };
};

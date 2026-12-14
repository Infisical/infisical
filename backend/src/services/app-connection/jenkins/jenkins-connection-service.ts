import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

import { AppConnection } from "../app-connection-enums";
import { listJenkinsFolders } from "./jenkins-connection-fns";
import { TJenkinsConnection } from "./jenkins-connection-types";

type TGetAppConnectionFunc = (
  app: AppConnection,
  connectionId: string,
  actor: TActorContext
) => Promise<TJenkinsConnection>;

export const jenkinsConnectionService = (
  getAppConnection: TGetAppConnectionFunc,
  gatewayConnectionService?: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">,
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
) => {
  const listFolders = async (connectionId: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.Jenkins, connectionId, actor);

    return listJenkinsFolders(appConnection, { gatewayConnectionService, gatewayRoutingService });
  };

  return {
    listFolders
  };
};

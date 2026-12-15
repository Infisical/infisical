import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";

import { listNutanixClusters } from "./nutanix-prism-central-connection-fns";
import {
  TNutanixPrismCentralConnection,
  TNutanixPrismCentralConnectionConfig
} from "./nutanix-prism-central-connection-types";

type TGetAppConnectionFunc = (
  app: AppConnection,
  connectionId: string,
  actor: TActorContext
) => Promise<TNutanixPrismCentralConnection>;

export const nutanixPrismCentralConnectionService = (
  getAppConnection: TGetAppConnectionFunc,
  gatewayConnectionService?: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">,
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
) => {
  const listClusters = async (
    { connectionId }: { connectionId: string },
    actor: TActorContext
  ): Promise<{ id: string; name: string }[]> => {
    const appConnection = await getAppConnection(AppConnection.NutanixPrismCentral, connectionId, actor);
    const effectiveGatewayId = gatewayRoutingService
      ? await gatewayRoutingService.resolveEffectiveGatewayId({
          gatewayId: appConnection.gatewayId,
          gatewayPoolId: appConnection.gatewayPoolId
        })
      : (appConnection.gatewayId ?? null);

    return listNutanixClusters(
      {
        ...appConnection,
        gatewayId: effectiveGatewayId,
        gatewayPoolId: null,
        orgId: actor.org.id
      } as TNutanixPrismCentralConnectionConfig,
      gatewayConnectionService
    );
  };

  return { listClusters };
};

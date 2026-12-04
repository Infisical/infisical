import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";

import { listPowerDnsZones } from "./powerdns-connection-fns";
import { TPowerDnsConnection, TPowerDnsConnectionConfig } from "./powerdns-connection-types";

type TGetAppConnectionFunc = (
  app: AppConnection,
  connectionId: string,
  actor: TActorContext
) => Promise<TPowerDnsConnection>;

export const powerDnsConnectionService = (
  getAppConnection: TGetAppConnectionFunc,
  gatewayConnectionService?: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">,
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
) => {
  const listZones = async (connectionId: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.PowerDns, connectionId, actor);

    return listPowerDnsZones({ ...appConnection, orgId: actor.org.id } as TPowerDnsConnectionConfig, {
      gatewayConnectionService,
      gatewayRoutingService
    });
  };

  return { listZones };
};

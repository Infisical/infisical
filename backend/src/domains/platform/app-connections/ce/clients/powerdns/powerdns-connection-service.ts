import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  TPowerDnsConnection,
  TPowerDnsConnectionConfig
} from "../../models/providers/powerdns/powerdns-connection-types";
import { listPowerDnsZones } from "./powerdns-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TPowerDnsConnection>;

export class PowerDnsConnectionService {
  constructor(
    private readonly getAppConnection: TGetAppConnectionFunc,
    private readonly gatewayV2Service?: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">,
    private readonly gatewayPoolService?: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">
  ) {}

  async listZones(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.PowerDns, connectionId, actor);

    return listPowerDnsZones({ ...appConnection, orgId: actor.org.id } as TPowerDnsConnectionConfig, {
      gatewayV2Service: this.gatewayV2Service,
      gatewayPoolService: this.gatewayPoolService
    });
  }
}

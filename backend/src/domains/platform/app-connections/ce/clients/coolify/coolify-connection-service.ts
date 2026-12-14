import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TCoolifyConnection } from "../../models/providers/coolify/coolify-connection-types";
import { listCoolifyResources } from "./coolify-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TCoolifyConnection>;

export class CoolifyConnectionService {
  constructor(
    private readonly getAppConnection: TGetAppConnectionFunc,
    private readonly gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">,
    private readonly gatewayPoolService: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">
  ) {}

  async listResources(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Coolify, connectionId, actor);

    return listCoolifyResources(appConnection, this.gatewayV2Service, this.gatewayPoolService);
  }
}

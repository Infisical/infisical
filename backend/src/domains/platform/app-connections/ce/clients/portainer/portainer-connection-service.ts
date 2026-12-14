import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TPortainerConnection } from "../../models/providers/portainer/portainer-connection-types";
import { listPortainerEnvironments, listPortainerStacks } from "./portainer-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TPortainerConnection>;

export class PortainerConnectionService {
  constructor(
    private readonly getAppConnection: TGetAppConnectionFunc,
    private readonly gatewayV2Service?: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">,
    private readonly gatewayPoolService?: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">
  ) {}

  async listEnvironments(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Portainer, connectionId, actor);

    return listPortainerEnvironments(appConnection, {
      gatewayV2Service: this.gatewayV2Service,
      gatewayPoolService: this.gatewayPoolService
    });
  }

  async listStacks(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Portainer, connectionId, actor);

    return listPortainerStacks(appConnection, {
      gatewayV2Service: this.gatewayV2Service,
      gatewayPoolService: this.gatewayPoolService
    });
  }
}

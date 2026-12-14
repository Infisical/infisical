import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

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
    private readonly gatewayConnectionService: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId" | "withProxy"
    >,
    private readonly gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
  ) {}

  async listResources(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Coolify, connectionId, actor);

    return listCoolifyResources(appConnection, this.gatewayConnectionService, this.gatewayRoutingService);
  }
}

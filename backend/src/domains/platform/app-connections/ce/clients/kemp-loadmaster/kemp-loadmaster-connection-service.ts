import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TKempLoadMasterConnection } from "../../models/providers/kemp-loadmaster/kemp-loadmaster-connection-types";
import { listKempVirtualServices } from "./kemp-loadmaster-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TKempLoadMasterConnection>;

export class KempLoadMasterConnectionService {
  constructor(
    private readonly getAppConnection: TGetAppConnectionFunc,
    private readonly gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">,
    private readonly gatewayPoolService: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">
  ) {}

  async listVirtualServices(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.KempLoadMaster, connectionId, actor);

    const gatewayId = await this.gatewayPoolService.resolveEffectiveGatewayId({
      gatewayId: appConnection.gatewayId,
      gatewayPoolId: appConnection.gatewayPoolId
    });

    const virtualServices = await listKempVirtualServices(
      { gatewayId, credentials: appConnection.credentials },
      this.gatewayV2Service
    );

    return virtualServices;
  }
}

import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  TNutanixPrismCentralConnection,
  TNutanixPrismCentralConnectionConfig
} from "../../models/providers/nutanix-prism-central/nutanix-prism-central-connection-types";
import { listNutanixClusters } from "./nutanix-prism-central-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TNutanixPrismCentralConnection>;

export class NutanixPrismCentralConnectionService {
  constructor(
    private readonly getAppConnection: TGetAppConnectionFunc,
    private readonly gatewayV2Service?: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">,
    private readonly gatewayPoolService?: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">
  ) {}

  async listClusters(
    { connectionId }: { connectionId: string },
    actor: TActorContext
  ): Promise<{ id: string; name: string }[]> {
    const appConnection = await this.getAppConnection(AppConnectionProvider.NutanixPrismCentral, connectionId, actor);
    const effectiveGatewayId = this.gatewayPoolService
      ? await this.gatewayPoolService.resolveEffectiveGatewayId({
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
      this.gatewayV2Service
    );
  }
}

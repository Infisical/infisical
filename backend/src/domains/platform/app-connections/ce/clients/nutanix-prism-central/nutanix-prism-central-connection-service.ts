import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  TNutanixPrismCentralConnection,
  TNutanixPrismCentralConnectionConfig
} from "../../models/providers/nutanix-prism-central/nutanix-prism-central-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listNutanixClusters } from "./nutanix-prism-central-connection-fns";

export class NutanixPrismCentralConnectionService {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly gatewayConnectionService?: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId" | "withProxy"
    >,
    private readonly gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
  ) {}

  async listClusters(
    { connectionId }: { connectionId: string },
    actor: TActorContext
  ): Promise<{ id: string; name: string }[]> {
    const appConnection = await this.getAppConnection<TNutanixPrismCentralConnection>(
      AppConnectionProvider.NutanixPrismCentral,
      connectionId,
      actor
    );
    const effectiveGatewayId = this.gatewayRoutingService
      ? await this.gatewayRoutingService.resolveEffectiveGatewayId({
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
      this.gatewayConnectionService
    );
  }
}

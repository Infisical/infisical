import { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";

import { AppConnectionProvider } from "../../../ce/models/app-connection-enums";
import { TConnectAppConnection } from "../../../ce/services/dependencies";
import { TChefConnection } from "../../models/providers/chef/chef-connection-types";
import { assertEnterpriseAppConnectionsPlan } from "../enterprise-plan-check";
import { ChefClient } from "./client";

export class ChefLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly licenseService: TLicenseService,
    private readonly gatewayConnectionService: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId" | "withProxy"
    >,
    private readonly gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
  ) {}

  private async getResolvedConnection(appConnectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TChefConnection>(
      AppConnectionProvider.Chef,
      appConnectionId,
      actor
    );

    if (!appConnection) {
      throw new PermissionDeniedError({ message: "App connection not found" });
    }

    const effectiveGatewayId = await this.gatewayRoutingService.resolveEffectiveGatewayId({
      gatewayId: appConnection.gatewayId,
      gatewayPoolId: appConnection.gatewayPoolId
    });

    return { ...appConnection, gatewayId: effectiveGatewayId, gatewayPoolId: null };
  }

  async listDataBags(appConnectionId: string, actor: TActorContext) {
    await assertEnterpriseAppConnectionsPlan(this.licenseService, actor.org.id);

    const appConnection = await this.getResolvedConnection(appConnectionId, actor);

    return new ChefClient(appConnection, this.gatewayConnectionService).listDataBags();
  }

  async listDataBagItems(appConnectionId: string, dataBagName: string, actor: TActorContext) {
    await assertEnterpriseAppConnectionsPlan(this.licenseService, actor.org.id);

    const appConnection = await this.getResolvedConnection(appConnectionId, actor);

    return new ChefClient(appConnection, this.gatewayConnectionService).listDataBagItems(dataBagName);
  }
}

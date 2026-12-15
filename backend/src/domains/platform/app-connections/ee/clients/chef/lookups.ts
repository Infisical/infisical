import { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";

import { AppConnectionProvider } from "../../../ce/models/app-connection-enums";
import { TConnectAppConnection } from "../../../ce/services/dependencies";
import { TChefConnection } from "../../models/providers/chef/chef-connection-types";
import { ChefClient } from "./client";

const checkPlan = async (licenseService: TLicenseService, orgId: string) => {
  const plan = await licenseService.getPlan(orgId);
  if (!plan.has(PlanFeature.EnterpriseAppConnections))
    throw new RuleViolationError({
      message:
        "Failed to use app connection due to plan restriction. Upgrade plan to access enterprise app connections."
    });
};

/** What the Chef connection routes look up, as the actor. */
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
    await checkPlan(this.licenseService, actor.org.id);

    const appConnection = await this.getResolvedConnection(appConnectionId, actor);

    return new ChefClient(appConnection, this.gatewayConnectionService).listDataBags();
  }

  async listDataBagItems(appConnectionId: string, dataBagName: string, actor: TActorContext) {
    await checkPlan(this.licenseService, actor.org.id);

    const appConnection = await this.getResolvedConnection(appConnectionId, actor);

    return new ChefClient(appConnection, this.gatewayConnectionService).listDataBagItems(dataBagName);
  }
}

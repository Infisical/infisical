import { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";

import { AppConnectionProvider } from "../../../ce/models/app-connection-enums";
import { TChefConnection } from "../../models/providers/chef/chef-connection-types";
import { listChefDataBagItems, listChefDataBags } from "./chef-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TChefConnection>;

// Enterprise check
const checkPlan = async (licenseService: TLicenseService, orgId: string) => {
  const plan = await licenseService.getPlan(orgId);
  if (!plan.has(PlanFeature.EnterpriseAppConnections))
    throw new RuleViolationError({
      message:
        "Failed to use app connection due to plan restriction. Upgrade plan to access enterprise app connections."
    });
};

export class ChefConnectionService {
  constructor(
    private readonly getAppConnection: TGetAppConnectionFunc,
    private readonly licenseService: TLicenseService,
    private readonly gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">,
    private readonly gatewayPoolService: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">
  ) {}

  private async getResolvedConnection(appConnectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Chef, appConnectionId, actor);

    if (!appConnection) {
      throw new PermissionDeniedError({ message: "App connection not found" });
    }

    const effectiveGatewayId = await this.gatewayPoolService.resolveEffectiveGatewayId({
      gatewayId: appConnection.gatewayId,
      gatewayPoolId: appConnection.gatewayPoolId
    });

    return { ...appConnection, gatewayId: effectiveGatewayId, gatewayPoolId: null };
  }

  async listDataBags(appConnectionId: string, actor: TActorContext) {
    await checkPlan(this.licenseService, actor.org.id);

    const appConnection = await this.getResolvedConnection(appConnectionId, actor);

    return listChefDataBags(appConnection, this.gatewayV2Service);
  }

  async listDataBagItems(appConnectionId: string, dataBagName: string, actor: TActorContext) {
    await checkPlan(this.licenseService, actor.org.id);

    const appConnection = await this.getResolvedConnection(appConnectionId, actor);

    return listChefDataBagItems(appConnection, dataBagName, this.gatewayV2Service);
  }
}

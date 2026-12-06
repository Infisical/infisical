import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { BadRequestError, ForbiddenRequestError } from "@app/lib/errors";

import { AppConnection } from "../../../../services/app-connection/app-connection-enums";
import { listChefDataBagItems, listChefDataBags } from "./chef-connection-fns";
import { TChefConnection } from "./chef-connection-types";

type TGetAppConnectionFunc = (
  app: AppConnection,
  connectionId: string,
  actor: TActorContext
) => Promise<TChefConnection>;

// Enterprise check
export const checkPlan = async (licenseService: TLicenseService, orgId: string) => {
  const plan = await licenseService.getPlan(orgId);
  if (!plan.has(PlanFeature.EnterpriseAppConnections))
    throw new BadRequestError({
      message:
        "Failed to use app connection due to plan restriction. Upgrade plan to access enterprise app connections."
    });
};

export const chefConnectionService = (
  getAppConnection: TGetAppConnectionFunc,
  licenseService: TLicenseService,
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">,
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
) => {
  const $getResolvedConnection = async (appConnectionId: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.Chef, appConnectionId, actor);

    if (!appConnection) {
      throw new ForbiddenRequestError({ message: "App connection not found" });
    }

    const effectiveGatewayId = await gatewayRoutingService.resolveEffectiveGatewayId({
      gatewayId: appConnection.gatewayId,
      gatewayPoolId: appConnection.gatewayPoolId
    });

    return { ...appConnection, gatewayId: effectiveGatewayId, gatewayPoolId: null };
  };

  const listDataBags = async (appConnectionId: string, actor: TActorContext) => {
    await checkPlan(licenseService, actor.org.id);

    const appConnection = await $getResolvedConnection(appConnectionId, actor);

    return listChefDataBags(appConnection, gatewayConnectionService);
  };

  const listDataBagItems = async (appConnectionId: string, dataBagName: string, actor: TActorContext) => {
    await checkPlan(licenseService, actor.org.id);

    const appConnection = await $getResolvedConnection(appConnectionId, actor);

    return listChefDataBagItems(appConnection, dataBagName, gatewayConnectionService);
  };

  return {
    listDataBags,
    listDataBagItems
  };
};

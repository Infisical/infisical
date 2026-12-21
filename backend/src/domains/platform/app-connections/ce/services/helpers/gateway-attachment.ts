import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { getMissingGatewayMessage, TGatewayReadService } from "@app/domains/platform/gateway/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermission,
  OrgPermissionGatewayActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";

const GATEWAY_PLAN_MESSAGE =
  "Your current plan does not support gateway usage with app connections. Please upgrade your plan or contact Infisical Sales for assistance.";

export const assertPlanAllowsGateways = async (licenseService: Pick<TLicenseService, "getPlan">, orgId: string) => {
  const plan = await licenseService.getPlan(orgId);
  if (!plan.has(PlanFeature.Gateway)) throw new RuleViolationError({ message: GATEWAY_PLAN_MESSAGE });
};

export const assertMayAttachGateways = (orgPermission: OrgPermission) => {
  orgPermission.assert({
    action: OrgPermissionGatewayActions.AttachGateways,
    subject: OrgPermissionSubjects.Gateway
  });
};

export const assertGatewayExists = async (
  gatewayReadService: Pick<TGatewayReadService, "findGatewayById">,
  gatewayId: string,
  orgId: string
) => {
  const gateway = await gatewayReadService.findGatewayById({ gatewayId, orgId });
  if (!gateway) throw new EntityNotFoundError({ message: getMissingGatewayMessage(gatewayId) });
};

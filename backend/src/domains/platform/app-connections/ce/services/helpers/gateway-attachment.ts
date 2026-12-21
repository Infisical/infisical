import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import {
  getMissingGatewayMessage,
  TGatewayAttachService,
  TGatewayReadService
} from "@app/domains/platform/gateway/ce/module";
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

/** The gateway exists in the org, and the org lets it be attached on its own rather than through a pool. */
export const assertGatewayAttachable = async (
  gateway: {
    gatewayReadService: Pick<TGatewayReadService, "findGatewayById">;
    gatewayAttachService: Pick<TGatewayAttachService, "assertIndividualGatewayAllowed">;
  },
  gatewayId: string,
  orgId: string
) => {
  const found = await gateway.gatewayReadService.findGatewayById({ gatewayId, orgId });
  if (!found) throw new EntityNotFoundError({ message: getMissingGatewayMessage(gatewayId) });
  await gateway.gatewayAttachService.assertIndividualGatewayAllowed({ orgId, gatewayId });
};

import { RuleViolationError } from "@app/domains/lib/errors";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";

export const assertGatewayPoolsOnPlan = async (licenseService: Pick<TLicenseService, "getPlan">, orgId: string) => {
  const plan = await licenseService.getPlan(orgId);
  if (!plan.has(PlanFeature.GatewayPool)) {
    throw new RuleViolationError({
      message: "Your current plan does not support gateway pools. Please upgrade to an Enterprise plan."
    });
  }
};

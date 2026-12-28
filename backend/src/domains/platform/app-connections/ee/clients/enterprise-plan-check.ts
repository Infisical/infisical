import { RuleViolationError } from "@app/domains/lib/errors";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";

export const assertEnterpriseAppConnectionsPlan = async (licenseService: TLicenseService, orgId: string) => {
  const plan = await licenseService.getPlan(orgId);
  if (!plan.has(PlanFeature.EnterpriseAppConnections))
    throw new RuleViolationError({
      message:
        "Failed to use app connection due to plan restriction. Upgrade plan to access enterprise app connections."
    });
};

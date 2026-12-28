import { RuleViolationError } from "@app/domains/lib/errors";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";

import { AppConnectionPlanType, AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_PLAN_MAP } from "../../models/app-connection-maps";

export const enterpriseAppCheck = async (
  licenseService: TLicenseService,
  appConnection: AppConnectionProvider,
  orgId: string,
  errorMessage: string
) => {
  if (APP_CONNECTION_PLAN_MAP[appConnection] === AppConnectionPlanType.Enterprise) {
    const plan = await licenseService.getPlan(orgId);
    if (!plan.has(PlanFeature.EnterpriseAppConnections))
      throw new RuleViolationError({
        message: errorMessage
      });
  }
};

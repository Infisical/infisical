import { PlanFeature, type TLicenseService } from "@app/domains/platform/license/ce/module";

export type TSecretScanningAttempt =
  | "access Secret Scanning Data Sources"
  | "access Secret Scanning Data Source"
  | "create Secret Scanning Data Source"
  | "update Secret Scanning Data Source"
  | "delete Secret Scanning Data Source"
  | "trigger scan for Secret Scanning Data Source"
  | "add Secret Scanning Resources"
  | "access Secret Scanning Resources"
  | "access Secret Scanning Scans"
  | "update Secret Scanning Findings"
  | "access Secret Scanning Configuration";

export const assertSecretScanningOnPlan = async (
  licenseService: Pick<TLicenseService, "getPlan">,
  { orgId, attempt }: { orgId: string; attempt: TSecretScanningAttempt }
): Promise<void> => {
  const plan = await licenseService.getPlan(orgId);
  plan.assert(
    PlanFeature.SecretScanning,
    `Failed to ${attempt} due to plan restriction. Upgrade plan to enable Secret Scanning.`
  );
};

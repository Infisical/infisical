import {
  type CapabilityUpgradeIntent,
  CustomRolesUpgradeIntent
} from "@app/components/license/UpgradeGate/capability-upgrade-intents";
import { isCustomOrgRole } from "@app/helpers/roles";

import { usePlanGate } from "../plan-gate";

export const CustomRoleEditUpgradeIntent = {
  ...CustomRolesUpgradeIntent,
  isEnterpriseFeature: false
} satisfies CapabilityUpgradeIntent;

export const useCustomRoleGate = (
  paywallKey: string,
  intent: CapabilityUpgradeIntent = CustomRolesUpgradeIntent
) => {
  const gate = usePlanGate("rbac", intent, paywallKey);
  const blocked = (roleSlug: string) => isCustomOrgRole(roleSlug) && gate.blocked();
  return { blocked, blockedAny: gate.blocked, upgradeGate: gate.upgradeGate };
};

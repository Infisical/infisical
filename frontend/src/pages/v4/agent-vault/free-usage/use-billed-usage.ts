import {
  OrgPermissionBillingActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import { getAgentVaultBilledUsage } from "@app/helpers/agentVaultBilledUsage";

import { useV4Adapter } from "../../data/adapters";
import { useV4Session } from "../../data/session/contract";

// What an org that pays for Agent Vault has brokered this billing period. Billing lives on the root org, so a
// sub-org gets null, as the upgrade dialog does.
export const useAgentVaultBilledUsage = (orgId: string, enabled = true) => {
  const { organization } = useV4Session();
  const { data: access } = useV4Adapter("agentVaultSettings").useAccess(orgId, enabled);
  const { data: orgPermission } = useV4Adapter("access").useOrgPermission({ orgId });
  const canReadBilling = Boolean(
    orgPermission?.permission?.can(OrgPermissionBillingActions.Read, OrgPermissionSubjects.Billing)
  );
  const isPaid = enabled && access?.state === "plan";
  const { data: overview } = useV4Adapter("billing").useOverview(orgId, {
    enabled: isPaid && !organization.isSubOrganization && canReadBilling
  });

  return isPaid ? getAgentVaultBilledUsage(overview) : null;
};

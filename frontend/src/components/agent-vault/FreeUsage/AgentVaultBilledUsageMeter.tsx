import { Link } from "@tanstack/react-router";

import {
  OrgPermissionBillingActions,
  OrgPermissionSubjects,
  useOrganization,
  useOrgPermission
} from "@app/context";
import { formatAgentVaultBill, getAgentVaultBilledUsage } from "@app/helpers/agentVaultBilledUsage";
import { useGetAgentVaultAccess } from "@app/hooks/api/agentVault";
import { useGetBillingOverview } from "@app/hooks/api/billing";

// The free meter's place once an org pays: what it has brokered this billing period and its bill so far. Billing
// lives on the root org, so a sub-org shows nothing, as the upgrade dialog does.
export const AgentVaultBilledUsageMeter = () => {
  const { currentOrg, isRootOrganization } = useOrganization();
  const { permission } = useOrgPermission();
  const { data: access } = useGetAgentVaultAccess();
  const canReadBilling = permission.can(
    OrgPermissionBillingActions.Read,
    OrgPermissionSubjects.Billing
  );
  const { data: overview } = useGetBillingOverview(currentOrg.id, {
    enabled: access?.state === "plan" && isRootOrganization && canReadBilling
  });

  const usage = access?.state === "plan" ? getAgentVaultBilledUsage(overview) : null;
  if (!usage) return null;

  let costLine: string | null = null;
  if (usage.isTrial) costLine = "Free during trial";
  else if (usage.billSoFar !== null)
    costLine = `Agent Vault bill so far: ${formatAgentVaultBill(usage.billSoFar)}`;

  return (
    <div className="mx-2 mb-1 rounded-md border border-border bg-container p-3 group-data-[collapsible=icon]:hidden">
      <div className="flex items-center gap-2">
        <span className="flex-1 text-sm font-medium">{usage.planName}</span>
        <Link
          to="/organizations/$orgId/billing"
          params={{ orgId: currentOrg.id }}
          className="text-xs text-muted underline-offset-2 hover:text-foreground hover:underline"
        >
          Usage & Billing
        </Link>
      </div>
      <p className="mt-2 text-xs text-foreground">
        {usage.requests.toLocaleString("en-US")} brokered requests
      </p>
      {usage.period && <p className="text-xs text-muted">{usage.period}</p>}
      {costLine && <p className="mt-1 text-xs text-muted">{costLine}</p>}
    </div>
  );
};

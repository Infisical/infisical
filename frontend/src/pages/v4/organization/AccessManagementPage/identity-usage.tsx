import { Grid } from "@infisical/cipher/ui/layout";
import { StatCard } from "@infisical/cipher/ui/stat-card";

import { getSelfHostedLicenseState } from "@app/components/license/self-hosted-license";
import {
  OrgPermissionBillingActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import type { BillingEntitlementDim } from "@app/hooks/api/billing/types";

import { useOrgId, useOrgPermission } from "../../access/permissions";
import { useV4Adapter } from "../../data/adapters";
import { useV4Session } from "../../data/session/contract";
import { dimCommitted, isIdentityDim } from "../BillingPage/billing-format";
import {
  dimAllowance,
  isNearLimit,
  useIdentitySplit,
  visibleDims
} from "../BillingPage/components/subscription-shared";
import { useOfflineBilling } from "../BillingPage/useOfflineBilling";

type UsageItem = { productId: string; productName: string; dim: BillingEntitlementDim };

const UsageCard = ({ orgId, item }: { orgId: string; item: UsageItem }) => {
  const { dim } = item;
  const split = useIdentitySplit(dim, { orgId, scope: "organization" });
  const allowance = dimAllowance(dim);
  const counts =
    split &&
    `${split.users.toLocaleString()} ${split.users === 1 ? "user" : "users"} and ${split.machines.toLocaleString()} ${split.machines === 1 ? "machine" : "machines"}`;
  const cap =
    allowance &&
    `${allowance.toLocaleString()} ${dimCommitted(dim) ? "committed" : "on your plan"}`;
  let note: string | undefined;
  if (counts && cap) note = `${counts}, out of ${cap}`;
  else if (counts) note = counts;
  else if (cap) note = `Out of ${cap}`;
  return (
    <StatCard
      label={`${item.productName} identities`}
      icon="users"
      tone={isNearLimit(dim) ? "warn" : "info"}
      value={dim.used}
      format="full"
      note={note}
      link={{ to: "/organizations/$orgId/billing", params: { orgId } }}
    />
  );
};

export const IdentityUsage = () => {
  const orgId = useOrgId();
  const session = useV4Session();
  const billing = useV4Adapter("billing");
  const { permission } = useOrgPermission();
  const canReadBilling =
    !session.organization.isSubOrganization &&
    permission.can(OrgPermissionBillingActions.Read, OrgPermissionSubjects.Billing);
  const { data: subscription, isPending: isSubscriptionPending } = billing.useSubscription(orgId);
  const isOffline = getSelfHostedLicenseState(subscription) === "offline";
  const onlineEnabled = canReadBilling && !isSubscriptionPending && !isOffline;
  const { data: onlineOverview } = billing.useOverview(orgId, { enabled: onlineEnabled });
  const { data: onlineCatalog = [] } = billing.useCatalog(orgId, { enabled: onlineEnabled });
  const offline = useOfflineBilling({
    orgId,
    scope: "organization",
    enabled: canReadBilling && isOffline
  });

  if (!canReadBilling) return null;
  const overview = isOffline ? offline.overview : onlineOverview;
  const catalog = isOffline ? offline.catalog : onlineCatalog;
  if (!overview) return null;

  const items: UsageItem[] = Object.entries(overview.entitlements)
    .filter(([, ent]) => ent.entitled)
    .flatMap(([productId, ent]) => {
      const product = catalog.find((candidate) => candidate.id === productId);
      return visibleDims(ent)
        .filter(isIdentityDim)
        .map((dim) => ({
          productId,
          productName: product?.name ?? productId,
          order: product?.displayOrder ?? Number.MAX_SAFE_INTEGER,
          dim
        }));
    })
    .sort((a, b) => a.order - b.order);
  if (items.length === 0) return null;

  return (
    <Grid gap={16} columns={3}>
      {items.map((item) => (
        <UsageCard key={`${item.productId}:${item.dim.key}`} orgId={orgId} item={item} />
      ))}
    </Grid>
  );
};

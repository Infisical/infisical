import { Card } from "@infisical/cipher/ui/card";
import { Link } from "@infisical/cipher/ui/link";
import { SmallText } from "@infisical/cipher/ui/text";

import {
  formatAgentVaultBill,
  type TAgentVaultBilledUsage
} from "@app/helpers/agentVaultBilledUsage";

import { orgHref, useGo } from "../../links";

export const BilledUsageMeter = ({
  orgId,
  usage
}: {
  orgId: string;
  usage: TAgentVaultBilledUsage | null;
}) => {
  const go = useGo();
  if (!usage) return null;

  let costLine: string | null = null;
  if (usage.isTrial) costLine = "Free during trial";
  else if (usage.billSoFar !== null)
    costLine = `Agent Vault bill so far: ${formatAgentVaultBill(usage.billSoFar)}`;

  return (
    <Card
      size="sm"
      aria-label="Agent Vault usage this billing period"
      title={usage.planName}
    >
      <SmallText>{usage.requests.toLocaleString("en-US")} brokered requests</SmallText>
      {usage.period && <SmallText muted>{usage.period}</SmallText>}
      {costLine && <SmallText muted>{costLine}</SmallText>}
      <Link underline="always" link={go.link(orgHref(orgId, "/billing"))}>
        Usage & billing
      </Link>
    </Card>
  );
};

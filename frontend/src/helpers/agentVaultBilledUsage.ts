import type { BillingOverview } from "@app/hooks/api/billing/types";

const AGENT_VAULT_PRODUCT_KEY = "agent_vault";
const BROKERED_REQUESTS_KEY = "agent_vault_brokered_requests";

export type TAgentVaultBilledUsage = {
  planName: string;
  requests: number;
  period: string | null;
  // Null when there is no amount to show: a trial, a contract, or a plan with no price for requests.
  billSoFar: number | null;
  isTrial: boolean;
};

const PLAN_NAMES: Record<string, string> = { pro: "Pro", enterprise: "Enterprise" };

// The billing API formats period dates as "December 3, 2026"; the sidebar has room for "Dec 3".
const shortDate = (date: string) => {
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return date;
  return parsed.toLocaleDateString("en-US", { month: "short", day: "numeric" });
};

// What an org that pays for Agent Vault has brokered this billing period, as the License Server rated it.
export const getAgentVaultBilledUsage = (
  overview: BillingOverview | undefined
): TAgentVaultBilledUsage | null => {
  const entitlement = overview?.entitlements[AGENT_VAULT_PRODUCT_KEY];
  if (!entitlement?.entitled) return null;

  const dim = entitlement.dimensions?.find(
    (candidate) => candidate.key === BROKERED_REQUESTS_KEY && candidate.metered
  );
  if (!dim?.usage) return null;

  const { periodStart, periodEnd, estimatedAmount, trial } = dim.usage;
  const isTrial = trial || Boolean(entitlement.isTrialing);
  const isContract = overview?.mode === "managed" || entitlement.planTier === "enterprise";
  const tier = entitlement.planTier ?? "";

  return {
    planName: PLAN_NAMES[tier] ?? (tier ? tier.charAt(0).toUpperCase() + tier.slice(1) : "Paid"),
    requests: dim.used,
    period: periodStart && periodEnd ? `${shortDate(periodStart)} – ${shortDate(periodEnd)}` : null,
    billSoFar: isTrial || isContract ? null : estimatedAmount,
    isTrial
  };
};

export const formatAgentVaultBill = (amount: number) =>
  amount.toLocaleString("en-US", { style: "currency", currency: "USD" });

import { SubscriptionPlan } from "@app/hooks/api/subscriptions/types";

const PRODUCT_NAMES = new Map([
  ["secrets_manager", "Secrets Management"],
  ["cert_management", "Certificate Management"],
  ["pam", "Privileged Access Management"],
  ["agent_vault", "Agent Vault"]
]);

const PLAN_LABELS = new Map([
  ["free", "Free"],
  ["pro", "Pro"],
  ["advanced", "Advanced"],
  ["enterprise", "Enterprise"],
  ["homelab", "Homelab"],
  ["legacy_pro_annual", "Pro"],
  ["legacy_team", "Team"],
  ["legacy_team_annual", "Team"],
  ["legacy_enterprise", "Enterprise"]
]);

const LIVE_STATUSES = ["active", "trialing", "grace"];

// The License Server keys this product "secrets_management"; the app uses "secrets_manager".
const SECRETS_MANAGER_ALIASES = ["legacy_secret_management", "secrets_management"];

// A homelab license puts every product on the License Server's "homelab" plan.
export const isHomelabLicense = (plans: SubscriptionPlan["productPlans"]) =>
  (plans ?? []).some(
    (plan) => plan.planKey === "homelab" && LIVE_STATUSES.includes(plan.status ?? "")
  );

export type ProductPlanSummary = {
  productKey: string;
  productName: string;
  planLabel: string;
  isTrialing: boolean;
};

export const getProductPlanSummaries = (plans: SubscriptionPlan["productPlans"]) => {
  const summaries = new Map<string, ProductPlanSummary>();
  (plans ?? []).forEach((plan) => {
    if (!LIVE_STATUSES.includes(plan.status ?? "")) return;

    const isTrialing = Boolean(plan.trialPlanKey || plan.status === "trialing");
    const planKey = isTrialing ? (plan.trialPlanKey ?? plan.planKey) : plan.planKey;
    if (!planKey || planKey === "free") return;

    const productKey = SECRETS_MANAGER_ALIASES.includes(plan.productKey)
      ? "secrets_manager"
      : plan.productKey;
    if (summaries.has(productKey) && plan.productKey !== productKey) return;

    summaries.set(productKey, {
      productKey,
      productName:
        PRODUCT_NAMES.get(productKey) ??
        productKey
          .split("_")
          .map((word) =>
            ["kms", "ai"].includes(word.toLowerCase())
              ? word.toUpperCase()
              : word.charAt(0).toUpperCase() + word.slice(1)
          )
          .join(" "),
      planLabel: PLAN_LABELS.get(planKey) ?? planKey.replace(/_/g, " "),
      isTrialing
    });
  });
  return [...summaries.values()];
};

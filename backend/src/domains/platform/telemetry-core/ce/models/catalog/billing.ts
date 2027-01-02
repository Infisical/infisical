import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

export type TBillingCheckoutSessionCreatedEvent = {
  event: TelemetryEventType.BillingCheckoutSessionCreated;
  properties: {
    productId: string;
    plan?: string;
    cadence?: "monthly" | "annual";
  };
};

export type TBillingProductActivatedEvent = {
  event: TelemetryEventType.BillingProductActivated;
  properties: {
    productId: string;
    plan?: string;
    cadence?: "monthly" | "annual";
    subscriptionId?: string;
  };
};

export type TBillingPlanUpgradedEvent = {
  event: TelemetryEventType.BillingPlanUpgraded;
  properties: {
    productId: string;
    fromPlan?: string;
    toPlan: string;
    subscriptionId?: string;
  };
};

// A trial is burned per PRODUCT, not per (product, plan): the trial-history gate discards plan_key
// (see TrialHistory.productKeys in the Billing domain), and the license server 409s a repeat. So TrialStarted fires at
// most once per (org, product) for the lifetime of the org. TrialCardRequired carries no such
// guarantee: abandoning the card-setup checkout grants nothing and retrying is safe, so the same org
// can emit it repeatedly for one product. Anything consuming these downstream must account for that.
// `plan` is recorded on both anyway. It doesn't gate, but it says which tier they actually wanted.
export type TTrialStartedEvent = {
  event: TelemetryEventType.TrialStarted;
  properties: {
    productId: string;
    plan: string;
  };
};

export type TTrialCardRequiredEvent = {
  event: TelemetryEventType.TrialCardRequired;
  properties: {
    productId: string;
    plan: string;
  };
};

export type TBillingTelemetryEvent =
  | TBillingCheckoutSessionCreatedEvent
  | TBillingProductActivatedEvent
  | TBillingPlanUpgradedEvent
  | TTrialStartedEvent
  | TTrialCardRequiredEvent;

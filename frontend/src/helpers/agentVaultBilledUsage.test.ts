import { describe, expect, test } from "vitest";

import type { BillingEntitlement, BillingOverview } from "@app/hooks/api/billing/types";

import { formatAgentVaultBill, getAgentVaultBilledUsage } from "./agentVaultBilledUsage";

const brokeredRequests = (
  overrides: { used?: number; estimatedAmount?: number | null; trial?: boolean } = {}
) => ({
  key: "agent_vault_brokered_requests",
  label: "Brokered Requests",
  noun: "request",
  unit: "request",
  metered: true,
  cadence: "monthly" as const,
  used: overrides.used ?? 95837,
  limit: null,
  committed: null,
  commitAvailable: false,
  onDemandAmount: 0,
  usage: {
    periodStart: "December 3, 2026",
    periodEnd: "January 2, 2027",
    asOf: null,
    estimatedAmount: overrides.estimatedAmount === undefined ? 9.08 : overrides.estimatedAmount,
    currentTier: 1,
    nextTierAt: null,
    earlierInPeriod: [],
    trial: overrides.trial ?? false
  }
});

const overviewWith = (
  entitlement: Partial<BillingEntitlement> | null,
  mode: BillingOverview["mode"] = "self-serve"
) =>
  ({
    mode,
    entitlements: entitlement
      ? {
          agent_vault: {
            entitled: true,
            planTier: "pro",
            dimensions: [brokeredRequests()],
            ...entitlement
          }
        }
      : {}
  }) as unknown as BillingOverview;

describe("getAgentVaultBilledUsage", () => {
  test("reads the period's brokered requests and the bill so far", () => {
    expect(getAgentVaultBilledUsage(overviewWith({}))).toEqual({
      planName: "Pro",
      requests: 95837,
      period: "Dec 3 – Jan 2",
      billSoFar: 9.08,
      isTrial: false
    });
  });

  test("is null without an Agent Vault entitlement or its metered usage", () => {
    expect(getAgentVaultBilledUsage(undefined)).toBeNull();
    expect(getAgentVaultBilledUsage(overviewWith(null))).toBeNull();
    expect(getAgentVaultBilledUsage(overviewWith({ entitled: false }))).toBeNull();
    expect(getAgentVaultBilledUsage(overviewWith({ dimensions: [] }))).toBeNull();
  });

  test("shows no amount during a trial", () => {
    const usage = getAgentVaultBilledUsage(
      overviewWith({ dimensions: [brokeredRequests({ trial: true })] })
    );
    expect(usage?.isTrial).toBe(true);
    expect(usage?.billSoFar).toBeNull();
  });

  test("shows no amount on a contract", () => {
    expect(
      getAgentVaultBilledUsage(overviewWith({ planTier: "enterprise" }))?.billSoFar
    ).toBeNull();
    expect(getAgentVaultBilledUsage(overviewWith({}, "managed"))?.billSoFar).toBeNull();
  });

  test("keeps a zero bill under the free band", () => {
    const usage = getAgentVaultBilledUsage(
      overviewWith({ dimensions: [brokeredRequests({ used: 4444, estimatedAmount: 0 })] })
    );
    expect(usage?.requests).toBe(4444);
    expect(usage?.billSoFar).toBe(0);
  });
});

describe("formatAgentVaultBill", () => {
  test("shows dollars and cents", () => {
    expect(formatAgentVaultBill(9.08)).toBe("$9.08");
    expect(formatAgentVaultBill(0)).toBe("$0.00");
  });
});

import { describe, expect, test } from "vitest";

import { DelegatedApprovalRequestBlocker, getDelegatedApprovalRequestBlocker } from "./delegated-approval-request";
import { DelegatedApprovalPolicyType } from "./delegated-enums";
import { ApprovalRequestStatus } from "./enums";

const pending = { status: ApprovalRequestStatus.Pending, expiresAt: null as Date | null };
const policy = { type: DelegatedApprovalPolicyType.ServiceNow, connectionId: "connection-1" };

describe("getDelegatedApprovalRequestBlocker", () => {
  test.each([
    ["the request is gone", null, policy, DelegatedApprovalRequestBlocker.Missing],
    [
      "the request is no longer pending",
      { ...pending, status: ApprovalRequestStatus.Cancelled },
      policy,
      DelegatedApprovalRequestBlocker.NotPending
    ],
    ["the request expired", { ...pending, expiresAt: new Date(0) }, policy, DelegatedApprovalRequestBlocker.Expired],
    ["the delegated policy was removed", pending, null, DelegatedApprovalRequestBlocker.PolicyRemoved],
    ["nothing blocks it", pending, policy, null]
  ])("reports when %s", (_, request, delegatedPolicy, expected) => {
    expect(getDelegatedApprovalRequestBlocker(request, delegatedPolicy)).toBe(expected);
  });
});

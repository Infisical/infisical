import { UnrecoverableError } from "bullmq";
import { describe, expect, test } from "vitest";

import { DelegatedApprovalPolicyType } from "../../models/delegated-enums";
import { requireDelegatedApprovalConnection } from "./delegated-approval";

const policy = { type: DelegatedApprovalPolicyType.ServiceNow, connectionId: "connection-1" };

describe("requireDelegatedApprovalConnection", () => {
  test("returns the policy's connection when it is in the request's org", () => {
    const rawConnection = { orgId: "org-1" };

    expect(
      requireDelegatedApprovalConnection({ rawConnection, delegatedPolicy: policy, organizationId: "org-1" })
    ).toBe(rawConnection);
  });

  test.each([
    ["is missing", null],
    ["belongs to another org", { orgId: "org-2" }]
  ])("names the connection and the app to pick when the connection %s", (_, rawConnection) => {
    const requireConnection = () =>
      requireDelegatedApprovalConnection({ rawConnection, delegatedPolicy: policy, organizationId: "org-1" });

    expect(requireConnection).toThrow(UnrecoverableError);
    expect(requireConnection).toThrow("App Connection with ID 'connection-1' was not found");
    expect(requireConnection).toThrow("ServiceNow Connection");
  });
});

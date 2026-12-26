import { describe, expect, test } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";

import {
  assertDelegatedApprovalPolicyConstraints,
  assertPolicyTypeSupportsDelegatedApproval
} from "./delegated-approval-policy";
import { ApprovalPolicyType, EnforcementLevel } from "./enums";

describe("assertDelegatedApprovalPolicyConstraints", () => {
  const valid = { enforcementLevel: EnforcementLevel.Hard, bypassers: [], allowedSelfApprovals: false };

  test("accepts a hard policy without bypassers or self approvals", () => {
    expect(() => assertDelegatedApprovalPolicyConstraints(valid)).not.toThrow();
    expect(() => assertDelegatedApprovalPolicyConstraints({ ...valid, bypassers: undefined })).not.toThrow();
  });

  test("rejects approvers", () => {
    expect(() =>
      assertDelegatedApprovalPolicyConstraints({ ...valid, approvers: [{ type: "user", id: "u1" }] })
    ).toThrow(RuleViolationError);
    expect(() => assertDelegatedApprovalPolicyConstraints({ ...valid, approvers: [] })).not.toThrow();
  });

  test("rejects soft enforcement", () => {
    expect(() =>
      assertDelegatedApprovalPolicyConstraints({ ...valid, enforcementLevel: EnforcementLevel.Soft })
    ).toThrow(RuleViolationError);
  });

  test("rejects bypassers", () => {
    expect(() =>
      assertDelegatedApprovalPolicyConstraints({ ...valid, bypassers: [{ type: "user", id: "u1" }] })
    ).toThrow(RuleViolationError);
  });

  test("rejects self approvals", () => {
    expect(() => assertDelegatedApprovalPolicyConstraints({ ...valid, allowedSelfApprovals: true })).toThrow(
      RuleViolationError
    );
  });
});

describe("assertPolicyTypeSupportsDelegatedApproval", () => {
  test("accepts secret access policies", () => {
    expect(() => assertPolicyTypeSupportsDelegatedApproval(ApprovalPolicyType.SecretAccess)).not.toThrow();
  });

  test.each([
    ApprovalPolicyType.SecretChange,
    ApprovalPolicyType.PamAccess,
    ApprovalPolicyType.CertRequest,
    ApprovalPolicyType.CertCodeSigning
  ])("rejects %s policies", (policyType) => {
    expect(() => assertPolicyTypeSupportsDelegatedApproval(policyType)).toThrow(RuleViolationError);
  });
});

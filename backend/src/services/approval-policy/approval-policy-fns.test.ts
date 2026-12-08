import { describe, expect, it } from "vitest";

import { ApproverType } from "./approval-policy-enums";
import { assertStepsCanComplete } from "./approval-policy-fns";

const userA = { type: ApproverType.User, id: "6f1c1f1e-3a51-4b7e-9d7e-6c6d7f0b1a01" };
const userB = { type: ApproverType.User, id: "6f1c1f1e-3a51-4b7e-9d7e-6c6d7f0b1a02" };
const group = { type: ApproverType.Group, id: "6f1c1f1e-3a51-4b7e-9d7e-6c6d7f0b1a03" };

describe("assertStepsCanComplete", () => {
  it("accepts steps whose approvers cover their required approvals", () => {
    expect(() =>
      assertStepsCanComplete([
        { requiredApprovals: 1, approvers: [userA] },
        { requiredApprovals: 2, approvers: [userA, userB] }
      ])
    ).not.toThrow();
  });

  it("refuses a step that needs more approvals than it has approvers, naming the step", () => {
    expect(() =>
      assertStepsCanComplete([
        { requiredApprovals: 1, approvers: [userA] },
        { requiredApprovals: 2, approvers: [userA] }
      ])
    ).toThrow(
      "Step 2 requires 2 approvals but only has 1 approver. Add approvers to the step or lower its required approvals."
    );
  });

  it("counts the same user listed twice once", () => {
    expect(() => assertStepsCanComplete([{ requiredApprovals: 2, approvers: [userA, userA] }])).toThrow(
      "Step 1 requires 2 approvals but only has 1 approver. Add approvers to the step or lower its required approvals."
    );
  });

  it("accepts a step whose required approvals could come from a group", () => {
    expect(() => assertStepsCanComplete([{ requiredApprovals: 3, approvers: [userA, group] }])).not.toThrow();
  });

  it("refuses a step with no approvers", () => {
    expect(() => assertStepsCanComplete([{ requiredApprovals: 1, approvers: [] }])).toThrow(
      "Step 1 has no approvers. Add at least one approver to the step."
    );
  });
});

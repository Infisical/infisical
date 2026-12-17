import { describe, expect, it } from "vitest";

import { ApproverType } from "@app/domains/platform/approvals/ce/module";

import { toSignerPolicySteps } from "./signer-fns";

describe("toSignerPolicySteps", () => {
  it("orders steps by step number and lists user approvers before groups", () => {
    expect(
      toSignerPolicySteps([
        { stepNumber: 2, name: "  ", requiredApprovals: 1, approverUserIds: [], approverGroupIds: ["g-1"] },
        { stepNumber: 1, name: " Security ", requiredApprovals: 2, approverUserIds: ["u-1", "u-2"] }
      ])
    ).toEqual([
      {
        name: "Security",
        requiredApprovals: 2,
        notifyApprovers: false,
        approvers: [
          { type: ApproverType.User, id: "u-1" },
          { type: ApproverType.User, id: "u-2" }
        ]
      },
      {
        name: null,
        requiredApprovals: 1,
        notifyApprovers: false,
        approvers: [{ type: ApproverType.Group, id: "g-1" }]
      }
    ]);
  });
});

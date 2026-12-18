import { ApprovalPolicy } from "../../models/approval-policy";
import { TApproverRecord } from "../../models/approver";
import { TAutoApprovalPolicyResponse } from "../../models/auto-approval-types";
import { TPolicyStepRecord } from "../../models/policy-step";

export type TPolicyStepResponse = {
  name?: string;
  requiredApprovals: number;
  notifyApprovers?: boolean;
  approvers: TApproverRecord[];
};

// Stored steps leave out a name that was never set and a notify flag that is null, as the API always has.
export const presentPolicyStep = (step: TPolicyStepRecord): TPolicyStepResponse => ({
  requiredApprovals: step.requiredApprovals,
  approvers: step.approvers,
  ...(step.name ? { name: step.name } : {}),
  ...(typeof step.notifyApprovers === "boolean" ? { notifyApprovers: step.notifyApprovers } : {})
});

export const presentPolicy = (policy: ApprovalPolicy, autoApproval: TAutoApprovalPolicyResponse) => {
  const record = policy.toJSON();
  return { ...record, steps: record.steps.map(presentPolicyStep), autoApproval };
};

export type TPolicyResponse = ReturnType<typeof presentPolicy>;

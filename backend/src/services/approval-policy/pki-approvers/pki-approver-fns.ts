import { TApprovalApprover } from "@app/domains/platform/approvals/ce/module";

export type TApproverEntry = TApprovalApprover;

export const approverKey = (approver: TApproverEntry) => `${approver.type}:${approver.id}`;

export enum StepShortfallKind {
  NoApprovers = "no-approvers",
  TooFewApprovers = "too-few-approvers"
}

export type TStepShortfall =
  | { kind: StepShortfallKind.NoApprovers }
  | { kind: StepShortfallKind.TooFewApprovers; requiredApprovals: number; approverCount: number };

export const getStepShortfall = ({
  requiredApprovals,
  approverCount
}: {
  requiredApprovals: number;
  approverCount: number;
}): TStepShortfall | null => {
  if (approverCount === 0) return { kind: StepShortfallKind.NoApprovers };
  if (requiredApprovals > approverCount) {
    return { kind: StepShortfallKind.TooFewApprovers, requiredApprovals, approverCount };
  }
  return null;
};

export const formatApproverCount = (count: number) => `${count} approver${count === 1 ? "" : "s"}`;

export const isApprovalRequestExpired = (
  request: { expiresAt?: Date | string | null },
  now: Date = new Date()
): boolean => Boolean(request.expiresAt && new Date(request.expiresAt) < now);

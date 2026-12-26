import { ApproverType } from "@app/domains/platform/approvals/ce/module";

export type TApproverEntry = { type: ApproverType; id: string };

export const toPolicyApprovers = (userIds: string[], groupIds: string[]): TApproverEntry[] => [
  ...userIds.map((id) => ({ type: ApproverType.User, id })),
  ...groupIds.map((id) => ({ type: ApproverType.Group, id }))
];

export const approverKey = (approver: TApproverEntry) => `${approver.type}:${approver.id}`;

export const isApprovalRequestExpired = (
  request: { expiresAt?: Date | string | null },
  now: Date = new Date()
): boolean => Boolean(request.expiresAt && new Date(request.expiresAt) < now);

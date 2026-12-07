import { TSecretApprovalRequest } from "@app/hooks/api/secretApprovalRequest/types";
import { ApprovalStatus } from "@app/hooks/api/types";

export const isChangeRequestMergeable = ({
  reviewers,
  policy,
  autoApprovedAt
}: TSecretApprovalRequest) =>
  Boolean(autoApprovedAt) ||
  reviewers.filter(({ status }) => status === ApprovalStatus.APPROVED).length >= policy.approvals;

export const doesChangeRequestNeedUserReview = (
  { policy, reviewers, autoApprovedAt }: TSecretApprovalRequest,
  userId: string
) =>
  !autoApprovedAt &&
  policy.approvers.some((approver) => approver.userId === userId) &&
  !reviewers.some((reviewer) => reviewer.userId === userId);

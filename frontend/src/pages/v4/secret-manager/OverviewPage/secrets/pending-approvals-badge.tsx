import { Badge } from "@infisical/cipher/ui/badge";

import { orgHref } from "../../../links";
import { usePendingApprovals } from "../../pending-approvals";
import { TabSection } from "../../SecretApprovalsPage/tabs";

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

const join = (parts: string[]) => parts.filter(Boolean).join(" and ");

export const PendingApprovalsBadge = ({
  orgId,
  projectId
}: {
  orgId: string;
  projectId: string;
}) => {
  const { changesToReview, accessToReview, changesMine, accessMine, total } =
    usePendingApprovals(projectId);
  const toReview = changesToReview + accessToReview;
  const mine = changesMine + accessMine;
  if (!total) return null;
  const changes = toReview ? changesToReview : changesMine;
  const reason = [
    toReview
      ? `${join([
          changesToReview ? plural(changesToReview, "change") : "",
          accessToReview ? plural(accessToReview, "access request") : ""
        ])} ${toReview === 1 ? "needs" : "need"} your approval.`
      : "",
    mine ? `You have ${plural(mine, "request")} waiting.` : ""
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <Badge
      tone="info"
      reason={reason}
      href={orgHref(
        orgId,
        `/projects/secret-management/${projectId}/approval?selectedTab=${
          changes ? TabSection.SecretApprovalRequests : TabSection.ResourceApprovalRequests
        }`
      )}
    >
      {plural(total, "pending approval")}
    </Badge>
  );
};

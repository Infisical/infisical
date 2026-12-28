import { TTransaction } from "@app/domains/lib/transactions";

import { ApprovalRequest } from "../../models/approval-request";
import { ApproverIdentity } from "../../models/approver-identity";
import { RequestStep } from "../../models/request-step";
import { TApprovalActor, TApprovalPolicyStore, TApprovalType } from "../dependencies";
import { ApprovalContext, PRIMARY } from "./approval-context";
import { assertActiveReviewer } from "./approver-access";

// Who may decide a step. Shared by approve and reject, before the lock and under it, and by canReview. Before the
// lock, callers read group memberships from the primary.
export const assertCanReviewStep = async ({
  type,
  request,
  step,
  actor,
  userGroupIds,
  policyStore,
  tx
}: {
  type: TApprovalType;
  request: ApprovalRequest;
  step: RequestStep;
  actor: TApprovalActor;
  userGroupIds: Set<string>;
  policyStore: Pick<TApprovalPolicyStore, "listByScope">;
  tx?: TTransaction;
}): Promise<ApproverIdentity> => {
  ApprovalContext.assertNotScopeNarrowed(actor);
  const reviewer = ApproverIdentity.of(actor.id, userGroupIds);
  step.assertNamesApprover(reviewer);
  await assertActiveReviewer({
    type,
    target: request.scopeTarget,
    reviewer: { id: actor.id, userGroupIds },
    approvers: step.approvers,
    policyStore,
    tx,
    policyReadOptions: PRIMARY
  });
  return reviewer;
};

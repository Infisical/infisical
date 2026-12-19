import { ApprovalRequest } from "../../models/approval-request";
import { ApproverIdentity } from "../../models/approver-identity";
import { ApprovalRequestApprovalDecision } from "../../models/enums";
import { RequestStep } from "../../models/request-step";
import { TApprovalActor, TApprovalReads, TApprovalType } from "../dependencies";
import { ApprovalContext } from "./approval-context";

// Approve, reject and the request page's canReview all ask whether this actor may decide the step in progress, so
// they share one check. Callers read group memberships from the primary, as the decision itself must.
export const assertCanReviewStep = async (args: {
  type: TApprovalType | undefined;
  reads: TApprovalReads;
  request: ApprovalRequest;
  step: RequestStep;
  actor: TApprovalActor;
  userGroupIds: Set<string>;
  decision: ApprovalRequestApprovalDecision;
}): Promise<void> => {
  ApprovalContext.assertNotScopeNarrowed(args.actor);
  args.step.assertNamesApprover(ApproverIdentity.of(args.actor.id, args.userGroupIds));
  await args.type?.assertCanReview?.({
    reads: args.reads,
    request: args.request.toJSON(),
    decision: args.decision,
    actor: args.actor,
    userGroupIds: args.userGroupIds,
    stepApprovers: args.step.approvers
  });
};

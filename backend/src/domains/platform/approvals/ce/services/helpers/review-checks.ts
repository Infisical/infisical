import { PermissionDeniedError } from "@app/domains/lib/errors";
import { TTransaction } from "@app/domains/lib/transactions";

import { TApprovalRequestRecord } from "../../models/approval-request";
import { ApprovalRequestApprovalDecision } from "../../models/enums";
import { TApprovalActor, TApprovalApprover } from "../dependencies";
import { ApprovalContext } from "./approval-context";

const NOT_ELIGIBLE = "You are not an eligible approver for this step";

// Approve, reject and the request page's canReview all ask whether this actor may decide the step in progress, so
// they share one check.
export class ReviewChecks {
  constructor(private readonly context: ApprovalContext) {}

  // Callers read group memberships from the primary, as the decision itself must.
  async assertCanReviewStep(args: {
    request: TApprovalRequestRecord;
    stepApprovers: TApprovalApprover[];
    actor: TApprovalActor;
    userGroupIds: Set<string>;
    decision: ApprovalRequestApprovalDecision;
  }): Promise<void> {
    ApprovalContext.assertNotScopeNarrowed(args.actor);
    if (!ApprovalContext.namesApprover(args.stepApprovers, args.actor.id, args.userGroupIds)) {
      throw new PermissionDeniedError({ message: NOT_ELIGIBLE });
    }
    await this.context.findType(args.request.type)?.assertCanReview?.({
      request: args.request,
      decision: args.decision,
      actor: args.actor,
      userGroupIds: args.userGroupIds,
      stepApprovers: args.stepApprovers
    });
  }

  // The check before the transaction only refuses early. A concurrent approval can advance the step, and a group
  // removal can land, between it and the lock, so the locked request's step is checked again with group memberships
  // read through the transaction, and returned for the decision under the same lock. A type's own check reads outside
  // it, so it isn't repeated here: that would take a second connection while this transaction holds one.
  async assertCanReviewLockedStep(
    tx: TTransaction,
    args: { stepApprovers: TApprovalApprover[]; actor: TApprovalActor }
  ): Promise<Set<string>> {
    const userGroupIds = await this.context.userGroupIdsWithin(tx, args.actor);
    if (!ApprovalContext.namesApprover(args.stepApprovers, args.actor.id, userGroupIds)) {
      throw new PermissionDeniedError({ message: NOT_ELIGIBLE });
    }
    return userGroupIds;
  }
}

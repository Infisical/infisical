import { Actor } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { TMembershipScope, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { ApproverType, TApprovalRequestView, TApprovalType } from "@app/domains/platform/approvals/ce/module";
import { ForbiddenRequestError } from "@app/lib/errors";

export type TApproverMembershipRule = {
  scope: TMembershipScope;
  // Left out when every role in the scope can approve.
  isApprovingRole?: (role: string) => boolean;
  // Lets a named group's members decide without the group holding a membership of its own.
  groupsNeedNoMembership?: boolean;
  refusals: { noAccess: string; groupLostAccess: string };
};

export type TApproverMembershipCheckDep = {
  membershipService: Pick<TMembershipService, "getMembersByActors" | "within">;
};

type TReviewArgs = Parameters<NonNullable<TApprovalType["assertCanReview"]>>[0];

// A request keeps the approvers it was raised with, so removing or demoting one leaves them named on it. Each entry
// is judged on its own: a user named only through a group that lost its access can't decide on the strength of an
// unrelated role. A null rule leaves the saved approvers as the only check.
export const approverMembershipCheckFactory = (
  { membershipService }: TApproverMembershipCheckDep,
  ruleOf: (request: TApprovalRequestView) => TApproverMembershipRule | null
): Required<Pick<TApprovalType, "assertCanReview" | "assertCanReviewWithin">> => {
  const assertStillApprover = async (
    { request, actor, userGroupIds, stepApprovers }: Omit<TReviewArgs, "reads">,
    findMembers: (scope: TMembershipScope, actors: Actor[]) => ReturnType<TMembershipService["getMembersByActors"]>
  ) => {
    const rule = ruleOf(request);
    if (!rule) return;
    const { scope, isApprovingRole, groupsNeedNoMembership, refusals } = rule;

    const memberships = await findMembers(scope, [
      Actor.user(actor.id),
      ...[...userGroupIds].map((id) => Actor.group(id))
    ]);
    const approving = memberships.filter(
      (membership) => membership.isActive && (!isApprovingRole || membership.roles.some((r) => isApprovingRole(r.role)))
    );
    const approvingGroupIds = new Set(approving.map((membership) => membership.viaGroupId));

    const canDecide = stepApprovers.some((approver) =>
      approver.type === ApproverType.User
        ? approver.id === actor.id && approving.length > 0
        : userGroupIds.has(approver.id) && (groupsNeedNoMembership || approvingGroupIds.has(approver.id))
    );
    if (canDecide) return;

    throw new ForbiddenRequestError({
      message: approving.length > 0 ? refusals.groupLostAccess : refusals.noAccess
    });
  };

  return {
    // Primary, since a lagging replica could still let a removed or demoted member decide.
    assertCanReview: (args) =>
      assertStillApprover(args, (scope, actors) =>
        membershipService.getMembersByActors(scope, actors, { readFrom: ReadFrom.Primary })
      ),
    assertCanReviewWithin: (tx, args) =>
      assertStillApprover(args, (scope, actors) => membershipService.within(tx).findMembersByActors(scope, actors))
  };
};

import { ResourceType } from "@app/db/schemas";
import { RESOURCE_SCOPE } from "@app/db/schemas/models";
import { Actor } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { TGroupService, TMembershipScope, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  ApproverType,
  TActiveApproversArgs,
  TApprovalScopeTarget,
  TApproverRules
} from "@app/domains/platform/approvals/ce/module";

export type TApproverAccessRule = {
  scope: TMembershipScope;
  // Left out when every role in the scope can approve.
  isApprovingRole?: (role: string) => boolean;
  // A temporary role that ran out no longer counts.
  ignoresExpiredRoles?: boolean;
  // Lets a named group's members decide without the group holding a membership of its own.
  groupsNeedNoMembership?: boolean;
};

// For a request without the scope a rule needs: leave it to the approvers it saved, or to nobody.
export enum ApproverAccessFallback {
  SavedApprovers = "saved-approvers",
  Nobody = "nobody"
}

export type TApproverAccessFilterDep = {
  membershipService: Pick<TMembershipService, "getMembersByActors" | "within">;
  groupService: Pick<TGroupService, "findUserGroupsInOrg">;
};

export const resourceMembershipScope = (
  { orgId, projectId }: TApprovalScopeTarget,
  resourceType: ResourceType,
  resourceId: string
): TMembershipScope => ({ scope: RESOURCE_SCOPE, orgId, projectId, resourceType, resourceId });

const PRIMARY = { readFrom: ReadFrom.Primary };

// Builds a type's filterActiveApprovers from the memberships of the scope its approvers belong to. Each entry is judged
// on its own: someone named only through a group that lost its access can't decide on the strength of an unrelated
// role.
export const approverAccessFilterFactory = (
  { membershipService, groupService }: TApproverAccessFilterDep,
  ruleOf: (target: TApprovalScopeTarget) => TApproverAccessRule | ApproverAccessFallback
): TApproverRules["filterActiveApprovers"] => {
  // Off the lock these read the primary, since a lagging replica could still count a removed or demoted member.
  const readsFor = (tx: TActiveApproversArgs["tx"]) => {
    if (tx) {
      const memberships = membershipService.within(tx);
      return {
        findMembers: (scope: TMembershipScope, actors: Actor[]) => memberships.findMembersByActors(scope, actors),
        findUserGroups: (input: { orgId: string; userId: string }) => memberships.findUserGroupsInOrg(input)
      };
    }
    return {
      findMembers: (scope: TMembershipScope, actors: Actor[]) =>
        membershipService.getMembersByActors(scope, actors, PRIMARY),
      findUserGroups: (input: { orgId: string; userId: string }) => groupService.findUserGroupsInOrg(input, PRIMARY)
    };
  };

  return async ({ approvers, tx, ...target }) => {
    const rule = ruleOf(target);
    if (approvers.length === 0 || rule === ApproverAccessFallback.SavedApprovers) return approvers;
    if (rule === ApproverAccessFallback.Nobody) return [];
    const { scope, isApprovingRole, ignoresExpiredRoles, groupsNeedNoMembership } = rule;
    const { findMembers, findUserGroups } = readsFor(tx);

    const findApprovingIds = async (actors: Actor[]) => {
      const memberships = actors.length ? await findMembers(scope, actors) : [];
      return new Set(
        memberships
          .filter((membership) => {
            if (!membership.isActive) return false;
            const roles = ignoresExpiredRoles ? membership.activeRoles() : membership.roles;
            if (ignoresExpiredRoles && roles.length === 0) return false;
            return !isApprovingRole || roles.some(({ role }) => isApprovingRole(role));
          })
          .map((membership) => membership.actor.id)
      );
    };

    const approvingIds = await findApprovingIds(
      approvers.map(({ type, id }) => (type === ApproverType.User ? Actor.user(id) : Actor.group(id)))
    );

    const groupIdsByUserId = new Map<string, string[]>();
    for (const { type, id } of approvers) {
      if (type === ApproverType.User && !approvingIds.has(id) && !groupIdsByUserId.has(id)) {
        // eslint-disable-next-line no-await-in-loop
        const groups = await findUserGroups({ orgId: target.orgId, userId: id });
        groupIdsByUserId.set(
          id,
          groups.map((group) => group.id)
        );
      }
    }
    const approvingGroupIds = await findApprovingIds(
      [...new Set([...groupIdsByUserId.values()].flat())].map((id) => Actor.group(id))
    );

    return approvers.filter(({ type, id }) =>
      type === ApproverType.Group
        ? groupsNeedNoMembership || approvingIds.has(id)
        : approvingIds.has(id) || groupIdsByUserId.get(id)?.some((groupId) => approvingGroupIds.has(groupId))
    );
  };
};

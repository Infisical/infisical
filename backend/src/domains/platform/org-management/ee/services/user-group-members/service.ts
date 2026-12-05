import { TGroups } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { Membership, TGroupManagementService } from "@app/domains/platform/access-control/ce/module";
import {
  OrgPermissionGroupActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TUserService } from "@app/domains/platform/user-accounts/ce/module";

import { TGroupUserView, TOidcGroupSync, TUserGroupChange, TUserGroupMemberships } from "../dependencies";

export type TUserGroupMemberInput = { actor: TActorContext; groupId: string; username: string };

// An admin adding or removing a user in one of the actor's org's groups, as the group member routes do it.
export type TUserGroupMemberService = {
  addUserToGroup(input: TUserGroupMemberInput): Promise<{ user: TGroupUserView; group: TGroups }>;
  removeUserFromGroup(input: TUserGroupMemberInput): Promise<{ user: TGroupUserView; group: TGroups }>;
};

// The group is the actor's org's own, so its root is the actor's.
const refOf = (actor: TActorContext, group: TGroups): TUserGroupChange["group"] => ({
  id: group.id,
  orgId: group.orgId,
  rootOrgId: actor.org.rootOrgId,
  slug: group.slug
});

const toView = (user: TGroupUserView): TGroupUserView => ({
  id: user.id,
  email: user.email,
  username: user.username,
  firstName: user.firstName,
  lastName: user.lastName
});

type TMemberChange = {
  bounds: OrgPermissionGroupActions;
  boundsRefusal: string;
  ssoRefusal: string;
};

const ADD: TMemberChange = {
  bounds: OrgPermissionGroupActions.AddMembers,
  boundsRefusal: "Failed to add user to more privileged group",
  ssoRefusal:
    "Cannot add user to group: OIDC group membership mapping is enabled - user must be assigned to this group in your OIDC provider."
};

const REMOVE: TMemberChange = {
  bounds: OrgPermissionGroupActions.RemoveMembers,
  boundsRefusal: "Failed to delete user from more privileged group",
  ssoRefusal:
    "Cannot remove user from group: OIDC group membership mapping is enabled - user must be removed from this group in your OIDC provider."
};

export class UserGroupMemberService implements TUserGroupMemberService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly groupManagementService: TGroupManagementService,
    private readonly userService: TUserService,
    private readonly userGroupMemberships: TUserGroupMemberships,
    private readonly oidcGroupSync: TOidcGroupSync
  ) {}

  async addUserToGroup(input: TUserGroupMemberInput) {
    const { group, user } = await this.authorize(input, ADD);
    const [added] = await this.userGroupMemberships.addUsers({
      group: refOf(input.actor, group),
      userIds: [user.id],
      strict: true
    });
    return { user: toView(added), group };
  }

  async removeUserFromGroup(input: TUserGroupMemberInput) {
    const { group, user } = await this.authorize(input, REMOVE);
    const [removed] = await this.userGroupMemberships.removeUsers({
      group: refOf(input.actor, group),
      userIds: [user.id],
      strict: true
    });
    return { user: toView(removed), group };
  }

  private async authorize({ actor, groupId, username }: TUserGroupMemberInput, change: TMemberChange) {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionGroupActions.Edit, subject: OrgPermissionSubjects.Groups });

    const orgGroup = await this.groupManagementService.findOrgGroup({ orgId: actor.org.id, groupId });
    if (!orgGroup) throw new EntityNotFoundError({ message: `Failed to find group with ID ${groupId}` });
    const { group } = orgGroup;

    if (group.orgId !== actor.org.id) {
      throw new PermissionDeniedError({
        message: `Group '${group.slug}' is owned by a parent organization. Its members must be managed from that organization.`
      });
    }

    if (await this.oidcGroupSync.managesGroupMemberships(group.orgId)) {
      throw new RuleViolationError({ message: change.ssoRefusal });
    }

    const held = await this.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: Membership.boundedSlugsOf(orgGroup.roles),
      ignoreUnresolvedRoles: true
    });
    permission.assertOutranks({
      actions: change.bounds,
      subject: OrgPermissionSubjects.Groups,
      held,
      message: change.boundsRefusal
    });

    const user = await this.userService.findUserByUsername(username);
    if (!user) throw new EntityNotFoundError({ message: `Failed to find user with username ${username}` });
    return { group, user };
  }
}

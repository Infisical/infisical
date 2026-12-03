import { TGroups } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import {
  TemporaryAccess,
  TGroupManagementService,
  TGroupMemberService,
  TOrgGroupRole
} from "@app/domains/platform/access-control/ce/module";
import { TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionGroupActions,
  OrgRoles,
  OrgPermissionSubjects,
  TOrganizationsService,
  TOrgPermissionService,
  TOrgRolePermission
} from "@app/domains/platform/organizations/ce/module";

import { User } from "../../../ce/models/user";
import { TSsoDirectory } from "../../../ce/services/dependencies";
import { TUserGroupMembershipStores } from "../dependencies";
import {
  TUserGroupMembershipTransaction,
  TUserGroupRef,
  UserGroupMembershipTransaction
} from "./user-group-membership-transaction";

// A user as the group member routes return it.
export type TGroupUserView = {
  id: string;
  email: string | null;
  username: string;
  firstName: string | null;
  lastName: string | null;
};

export type TUserGroupMemberInput = { actor: TActorContext; groupId: string; username: string };

export type TUserGroupMembershipService = {
  addUserToGroup(input: TUserGroupMemberInput): Promise<{ user: TGroupUserView; group: TGroups }>;
  removeUserFromGroup(input: TUserGroupMemberInput): Promise<{ user: TGroupUserView; group: TGroups }>;
  // The root of a group's org, which a TUserGroupRef carries. Read it before opening the transaction a within(tx)
  // call joins: it reads the pool.
  resolveRootOrgId(orgId: string): Promise<string>;
  within(tx: TTransaction): TUserGroupMembershipTransaction;
};

const toBoundsTargets = (rolePermissions: TOrgRolePermission[]) =>
  rolePermissions.map(({ permission, role }) => ({ permission, roleSlug: role?.slug }));

// The roles a group holds now, by slug, for comparing it against the actor's own permission.
const heldRoleSlugs = (roles: TOrgGroupRole[]) => [
  ...new Set(
    OrgRoles.rolesNeedingBounds(
      roles
        .filter((role) => TemporaryAccess.restore(role).isActive())
        .map((role) => ({ role: role.customRoleSlug || role.role }))
    ).map((role) => role.role)
  )
];

// The group is the actor's org's own, so its root is the actor's.
const refOf = (actor: TActorContext, group: TGroups): TUserGroupRef => ({
  id: group.id,
  orgId: group.orgId,
  rootOrgId: actor.org.rootOrgId,
  slug: group.slug
});

const toView = (user: User): TGroupUserView => ({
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

// Who is in a user group, as the group member routes and the identity provider syncs change it. Access Control keeps
// the rows; this decides who may change them and turns users into pending or accepted members.
export class UserGroupMembershipService implements TUserGroupMembershipService {
  constructor(
    private readonly userStore: { findByUsername(username: string): Promise<User | null> },
    private readonly transactionRunner: TTransactionRunner<TUserGroupMembershipStores>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly groupManagementService: Pick<TGroupManagementService, "findOrgGroup">,
    private readonly groupMemberService: TGroupMemberService,
    private readonly usageMeteringService: TUsageMeteringService,
    private readonly organizationsService: Pick<TOrganizationsService, "resolveRootOrgId">,
    private readonly ssoDirectory: TSsoDirectory
  ) {}

  async addUserToGroup(input: TUserGroupMemberInput) {
    const { group, user } = await this.authorize(input, ADD);
    const [added] = await this.transactionRunner.run(({ tx }) =>
      this.within(tx).addUsers({ group: refOf(input.actor, group), userIds: [user.id], strict: true })
    );
    return { user: toView(added), group };
  }

  async removeUserFromGroup(input: TUserGroupMemberInput) {
    const { group, user } = await this.authorize(input, REMOVE);
    const [removed] = await this.transactionRunner.run(({ tx }) =>
      this.within(tx).removeUsers({ group: refOf(input.actor, group), userIds: [user.id], strict: true })
    );
    return { user: toView(removed), group };
  }

  resolveRootOrgId(orgId: string): Promise<string> {
    return this.organizationsService.resolveRootOrgId(orgId);
  }

  within(tx: TTransaction): TUserGroupMembershipTransaction {
    return new UserGroupMembershipTransaction(
      this.transactionRunner.within(tx),
      this.groupMemberService,
      this.usageMeteringService
    );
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

    if (await this.ssoDirectory.managesGroupMemberships(group.orgId)) {
      throw new RuleViolationError({ message: change.ssoRefusal });
    }

    const held = await this.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: heldRoleSlugs(orgGroup.roles),
      ignoreUnresolvedRoles: true
    });
    permission.assertBounds({
      actions: change.bounds,
      subject: OrgPermissionSubjects.Groups,
      targets: toBoundsTargets(held),
      message: change.boundsRefusal
    });

    // Case sensitive, as usernames are stored.
    const user = await this.userStore.findByUsername(username);
    if (!user) throw new EntityNotFoundError({ message: `Failed to find user with username ${username}` });
    return { group, user };
  }
}

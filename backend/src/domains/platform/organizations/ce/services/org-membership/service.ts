import { AccessScope, OrganizationActionScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { Actor, TActorContext, TActorContextBase } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import {
  Membership,
  TGroupMembershipFilter,
  TGroupMembershipView,
  TGroupService,
  TMembershipPlanFlags,
  TMembershipRecord,
  TMembershipService,
  TRoleInput,
  TRoleService
} from "@app/domains/platform/access-control/ce/module";
import { Plan, PlanFeature, PlanLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { InviteSeats } from "../../models/invite-seats";
import { OrgLevel } from "../../models/org-level";
import { OrgRoles } from "../../models/org-roles";
import {
  ORG_MEMBER_PERMISSIONS,
  OrgMemberKind,
  OrgPermissionSubjects,
  OrgPermissionSubOrgActions
} from "../../models/permissions/org-permission-set";
import { TActorContextService } from "../actor-context/service";
import { TOrganizationsStores, TOrganizationStore } from "../dependencies";
import { TOrgPermissionService } from "../org-permission/service";

export type TOrgGroupMember = { id: string; name: string };

export type TAddOrgGroupInput = { actor: TActorContext; groupId: string; roles: TRoleInput[] };

export type TUpdateOrgGroupInput = { actor: TActorContext; groupId: string; roles: TRoleInput[] };

export type TGetOrgGroupInput = { actor: TActorContext; groupId: string };

export type TListOrgGroupsInput = { actor: TActorContext; filter: TGroupMembershipFilter };

// The actor owner's own check. Runs at a fixed point to keep refusal order. Its error reaches the caller as is.
type TActorCheck = () => void | Promise<void>;

export type TAuthorizeUserUpdateInput = {
  actor: TActorContext;
  orgId: string;
  membershipId: string;
  role?: string;
  isActive?: boolean;
  metadata?: { key: string; value: string }[];
  // Runs once the membership is found, before any boundary check.
  assertTarget?: (target: { userId: string }) => void | Promise<void>;
};

// Apply with within(tx).applyChange.
export type TOrgMemberChange = {
  orgId: string;
  membershipId: string;
  actor: Actor;
  roles?: { roles: TRoleInput[]; customRoleIds: ReadonlyMap<string, string> };
  isActive?: boolean;
  attributes?: { key: string; value: string }[];
  mustRetainAdmin: boolean;
};

export type TAuthorizeUserRemovalInput = { actor: TActorContext; orgId: string; membershipIds: string[] };

export type TAuthorizeIdentityAddInput = {
  actor: TActorContext;
  identityId: string;
  roles: TRoleInput[];
  assertIdentity: TActorCheck;
};

export type TOrgMemberAddition = {
  orgId: string;
  actor: Actor;
  roles: TRoleInput[];
  customRoleIds: ReadonlyMap<string, string>;
  // Users only: Invited or Accepted, and the address the invite went to.
  status?: OrgMembershipStatus;
  inviteEmail?: string;
};

export type TAuthorizeUserAddInput = {
  actor: TActorContext;
  // A built-in role's slug or a custom role's slug; without one, the org's default role.
  role?: string;
  // Users the actor named who are not members of the org yet, and addresses no account holds yet.
  newMembers: { id: string; email?: string | null }[];
  newUserEmails: string[];
  // Runs once the permission, privilege and seat checks passed, before the sub-org's root membership check.
  assertInvitees: TActorCheck;
};

// The roles an authorized user add assigns, for addUserMember.
export type TOrgUserAddition = { orgId: string; roles: TRoleInput[]; customRoleIds: ReadonlyMap<string, string> };

export type TAddUserMemberInput = {
  orgId: string;
  // Each user, with the address its invitation went to.
  users: { userId: string; inviteEmail?: string }[];
  status: OrgMembershipStatus;
  // What authorizeUserAdd resolved; without it, the org's default role.
  addition?: TOrgUserAddition;
  // Refuses a membership the user already holds that is inactive.
  refuseInactive?: boolean;
  // Checks a new membership against the plan's seats, naming the provisioning method in the refusal. The count is read
  // before the transaction and not locked, so two sign-ins at the cap can both get in, as SSO provisioning always has.
  seatCheckVia?: string;
  // Invitations on a free plan: the new members are counted against this plan's seats under the org's invite seat
  // lock, pending invitations included, and either all of them are added or none.
  inviteSeatPlan?: Plan;
  // Replaces each user's org attributes, whether or not the membership is new.
  attributes?: { key: string; value: string }[];
  // False adds new memberships deactivated; an existing membership keeps its state.
  isActive?: boolean;
};

export type TAuthorizeIdentityUpdateInput = {
  actor: TActorContext;
  identityId: string;
  roles: TRoleInput[];
  isActive?: boolean;
  assertIdentity: TActorCheck;
};

export type TAuthorizeIdentityRemovalInput = {
  actor: TActorContext;
  identityId: string;
  assertIdentity: TActorCheck;
};

// Who may change an org's members, the privilege boundary and the org's rules. Access Control stores the rows.
export type TOrgMembershipService = {
  // Links a root org's group into the actor's sub-org.
  addGroup(input: TAddOrgGroupInput): Promise<{ group: TOrgGroupMember }>;
  updateGroup(input: TUpdateOrgGroupInput): Promise<{ group: TOrgGroupMember }>;
  getGroup(input: TGetOrgGroupInput): Promise<TGroupMembershipView>;
  listGroups(input: TListOrgGroupsInput): Promise<{ memberships: TGroupMembershipView[]; totalCount: number }>;
  // These only decide. The caller owns the tx (PAM sessions, token revocation markers) and applies via within(tx).
  // Unlinking a root org's group from the actor's sub-org: apply with within(tx).unlinkGroup.
  authorizeGroupUnlink(input: TGetOrgGroupInput): Promise<{ group: TOrgGroupMember }>;
  authorizeUserUpdate(input: TAuthorizeUserUpdateInput): Promise<TOrgMemberChange>;
  authorizeUserRemoval(input: TAuthorizeUserRemovalInput): Promise<void>;
  authorizeIdentityAdd(input: TAuthorizeIdentityAddInput): Promise<TOrgMemberAddition>;
  authorizeIdentityUpdate(input: TAuthorizeIdentityUpdateInput): Promise<TOrgMemberChange>;
  authorizeIdentityRemoval(input: TAuthorizeIdentityRemovalInput): Promise<{ membershipId: string }>;
  // Who may add these users to the actor's org, and with which role. Refuses in the order legacy did: permission, the
  // privilege boundary, the plan's seats, assertInvitees, a sub-org's root membership, then the custom role.
  authorizeUserAdd(input: TAuthorizeUserAddInput): Promise<TOrgUserAddition>;
  // Adds the users to the org unless they are already members, in its own transaction, for invites and for sign-ins
  // that provision their account. Idempotent: a user who is already a member is left as it is. Returns who it added.
  addUserMember(input: TAddUserMemberInput): Promise<{ addedUserIds: string[] }>;
  within(tx: TTransaction): TOrgMembershipTransaction;
};

export type TOrgMembershipTransaction = {
  // Refuses an actor that is already a member.
  addMember(addition: TOrgMemberAddition): Promise<TMembershipRecord>;
  // wasActive is read under the membership's row lock, before the change.
  applyChange(change: TOrgMemberChange): Promise<{ wasActive: boolean; membership: TMembershipRecord }>;
  // Removes the group's org membership and its rows in these projects. Resource rows stay with the caller.
  unlinkGroup(input: { orgId: string; groupId: string; projectIds: string[] }): Promise<void>;
  // Takes the users out of the org outright: their rows here and in its sub-orgs, and their place in the groups those
  // orgs own. Refuses to leave the org without an admin, then to remove removedByUserId (that order is API contract).
  // Project access stays with the caller.
  removeUsers(input: {
    orgId: string;
    membershipIds: string[];
    subOrgIds: string[];
    removedByUserId?: string;
  }): Promise<{ removed: TMembershipRecord[]; userIds: string[] }>;
};

const orgScopeOf = (actor: TActorContext) => ({ scope: AccessScope.Organization as const, orgId: actor.org.id });

const defaultRoleOf = async (
  stores: TOrganizationsStores,
  orgId: string
): Promise<{ roles: TRoleInput[]; customRoleIds: ReadonlyMap<string, string> }> => {
  const defaultRole = await stores.organizationStore.findDefaultMembershipRole(orgId);
  if (!defaultRole) throw new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });
  // The default role is stored as a custom role's id, so it needs no slug lookup or plan check: the org's settings
  // accepted it when it was set.
  const customRoleIds = OrgRoles.isBuiltInRole(defaultRole)
    ? new Map<string, string>()
    : new Map([[defaultRole, defaultRole]]);
  return { roles: [{ role: defaultRole, isTemporary: false }], customRoleIds };
};

const membershipNotFound = (membershipId: string) =>
  new EntityNotFoundError({ message: `Organization membership with ID '${membershipId}' not found` });

export class OrgMembershipService implements TOrgMembershipService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly actorContextService: TActorContextService<TActorContextBase>,
    private readonly licenseService: TLicenseService,
    private readonly membershipService: TMembershipService,
    private readonly groupService: TGroupService,
    private readonly roleService: TRoleService,
    private readonly organizationStore: Pick<TOrganizationStore, "findDefaultMembershipRole">,
    private readonly transactionRunner: TTransactionRunner<TOrganizationsStores>
  ) {}

  async authorizeUserAdd({
    actor,
    role: requestedRole,
    newMembers,
    newUserEmails,
    assertInvitees
  }: TAuthorizeUserAddInput): Promise<TOrgUserAddition> {
    const orgId = actor.org.id;
    const role = requestedRole ?? (await this.defaultRoleSlug(orgId));
    const { subject, create, grantPrivileges } = ORG_MEMBER_PERMISSIONS[OrgMemberKind.User];
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: create, subject });

    if (OrgRoles.rolesNeedingBounds([{ role }]).length) {
      const requested = await this.orgPermissionService.getOrgPermissionByRoles({ orgId, roles: [role] });
      permission.assertCanGrant({
        actions: grantPrivileges,
        subject,
        roles: requested,
        message: "Failed to assign the requested role to a new org member"
      });
    }

    const plan = await this.licenseService.getPlan(orgId);
    if (plan.isLimited(PlanLimit.Identities)) {
      InviteSeats.assertNotFull(plan, (await this.licenseService.getSeatUsage(orgId)).identitiesUsed);
    }

    await assertInvitees();

    if (OrgLevel.of(actor.org).isSubOrg()) {
      const rootMembers = await this.membershipService.getMembersByActors(
        { scope: AccessScope.Organization, orgId: actor.org.rootOrgId },
        newMembers.map((member) => Actor.user(member.id))
      );
      const rootMemberIds = new Set(rootMembers.map((membership) => membership.actor.id));
      if (rootMemberIds.size !== newMembers.length || newUserEmails.length) {
        const emails = [
          ...newMembers.filter((member) => !rootMemberIds.has(member.id)).map((member) => member.email),
          ...newUserEmails
        ].join(",");
        throw new RuleViolationError({
          message: `Users with email ${emails}  doesn't have membership in root organization`
        });
      }
    }

    let customRoleIds: ReadonlyMap<string, string> = new Map();
    if (!OrgRoles.isBuiltInRole(role)) {
      if (!plan.has(PlanFeature.Rbac)) {
        throw new RuleViolationError({
          message:
            "Failed to set custom default role due to plan RBAC restriction. Upgrade plan to set custom default org membership role."
        });
      }
      const [resolved] = await this.roleService.resolveRoles({
        owner: { orgId },
        slugs: [role],
        builtInSlugs: OrgRoles.builtInSlugs,
        ignoreUnresolvedRoles: true
      });
      if (!resolved?.role) throw new EntityNotFoundError({ message: "One or more custom roles not found" });
      customRoleIds = new Map([[role, resolved.role.id]]);
    }
    return { orgId, roles: [{ role, isTemporary: false }], customRoleIds };
  }

  async addUserMember({
    orgId,
    users,
    status,
    addition,
    refuseInactive,
    seatCheckVia,
    inviteSeatPlan,
    attributes,
    isActive
  }: TAddUserMemberInput): Promise<{ addedUserIds: string[] }> {
    const plan = seatCheckVia ? await this.licenseService.getPlan(orgId) : null;
    const seatUsage = plan?.isLimited(PlanLimit.Identities) ? await this.licenseService.getSeatUsage(orgId) : null;
    const scope = { scope: AccessScope.Organization as const, orgId };
    const inviteEmails = new Map(
      users.flatMap(({ userId, inviteEmail }) => (inviteEmail ? [[userId, inviteEmail] as const] : []))
    );
    return this.transactionRunner.run(async ({ stores, tx }) => {
      const memberships = this.membershipService.within(tx);
      if (inviteSeatPlan) await stores.organizationLocks.lockInviteSeats(orgId);
      const existingIds = new Set<string>();
      for (const { userId } of users) {
        // eslint-disable-next-line no-await-in-loop
        const existing = await memberships.findMember(scope, Actor.user(userId));
        if (existing && refuseInactive && !existing.isActive) {
          throw new PermissionDeniedError({ message: "User organization membership is inactive" });
        }
        if (existing) existingIds.add(userId);
      }
      const newUserIds = [...new Set(users.map(({ userId }) => userId))].filter((userId) => !existingIds.has(userId));
      if (newUserIds.length) {
        const roles = addition ?? (await defaultRoleOf(stores, orgId));
        if (plan && seatUsage) seatUsage.assertAvailable(plan, seatCheckVia);
        if (inviteSeatPlan) {
          InviteSeats.assertRoom(
            inviteSeatPlan,
            await stores.billableActorStore.countSeatHolders(orgId),
            newUserIds.length
          );
        }
        await memberships.addMembers({
          scope,
          actors: newUserIds.map((userId) => Actor.user(userId)),
          roles: roles.roles,
          customRoleIds: roles.customRoleIds,
          status,
          inviteEmails: inviteEmails.size ? inviteEmails : undefined,
          isActive,
          ifAlreadyMember: "skip"
        });
      }
      if (attributes) {
        for (const { userId } of users) {
          // eslint-disable-next-line no-await-in-loop
          await memberships.replaceAttributes({ orgId, actor: Actor.user(userId), attributes });
        }
      }
      return { addedUserIds: newUserIds };
    });
  }

  // The default role is stored as a custom role's id, and checks name roles by slug.
  private async defaultRoleSlug(orgId: string): Promise<string> {
    const defaultRole =
      (await this.organizationStore.findDefaultMembershipRole(orgId, { readFrom: ReadFrom.Primary })) ??
      OrgMembershipRole.NoAccess;
    if (OrgRoles.isBuiltInRole(defaultRole)) return defaultRole;
    const custom = await this.roleService.findRoleById({ orgId }, defaultRole);
    if (!custom) throw new EntityNotFoundError({ message: "Default custom role not found" });
    return custom.slug;
  }

  async addGroup({ actor, groupId, roles }: TAddOrgGroupInput): Promise<{ group: TOrgGroupMember }> {
    const groupRef = Actor.group(groupId);
    Membership.assertValidRoles(groupRef, roles);

    const level = OrgLevel.of(actor.org);
    level.assertCanLinkGroups();
    await this.assertCanLinkRootGroups(actor);

    const { subject, create, grantPrivileges } = ORG_MEMBER_PERMISSIONS[OrgMemberKind.Group];
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      scope: OrganizationActionScope.ChildOrganization
    });
    permission.assert({ action: create, subject });

    const group = await this.findVisibleGroup(actor, groupId);
    level.assertGroupIsLinkable(group);

    const requested = await this.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: OrgRoles.rolesNeedingBounds(roles).map((role) => role.role)
    });
    permission.assertCanGrant({
      actions: grantPrivileges,
      subject,
      roles: requested,
      message: "Failed to link group to sub-organization"
    });

    await this.membershipService.addMembers({
      scope: orgScopeOf(actor),
      actors: [groupRef],
      roles,
      builtInRoles: OrgRoles.builtInSlugs,
      plan: await this.planFlags(actor.org.id, roles),
      ifAlreadyMember: "refuse"
    });
    return { group: { id: group.id, name: group.name } };
  }

  async updateGroup({ actor, groupId, roles }: TUpdateOrgGroupInput): Promise<{ group: TOrgGroupMember }> {
    const { subject, edit, grantPrivileges } = ORG_MEMBER_PERMISSIONS[OrgMemberKind.Group];
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: edit, subject });

    const level = OrgLevel.of(actor.org);
    const group = await this.findVisibleGroup(actor, groupId);
    if (level.isLinkedFromRoot(group)) await this.assertCanLinkRootGroups(actor);

    const requested = await this.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: OrgRoles.rolesNeedingBounds(roles).map((role) => role.role)
    });
    const current = await this.groupService.findGroupMembership(orgScopeOf(actor), groupId);
    const held = await this.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: current ? Membership.boundedSlugsOf(current.roles) : [],
      ignoreUnresolvedRoles: true
    });
    permission.assertOutranks({
      actions: grantPrivileges,
      subject,
      held,
      message: "Failed to change the roles of a more privileged group"
    });
    permission.assertCanGrant({
      actions: grantPrivileges,
      subject,
      roles: requested,
      message: "Failed to create group org membership"
    });

    // Clients rely on this refusal order: plan, then the role rules, then whether the group is a member.
    const plan = await this.planFlags(actor.org.id, roles);
    Membership.assertPlanAllowsRoles(Actor.group(groupId), roles, OrgRoles.builtInSlugs, plan);
    Membership.assertValidRoles(Actor.group(groupId), roles);

    if (!current) throw new RuleViolationError({ message: "Group doesn't have membership" });

    await this.membershipService.changeMembership({
      membershipId: current.id,
      roles,
      builtInRoles: OrgRoles.builtInSlugs,
      plan
    });
    return { group: { id: group.id, name: group.name } };
  }

  async authorizeGroupUnlink({ actor, groupId }: TGetOrgGroupInput): Promise<{ group: TOrgGroupMember }> {
    const { subject, delete: remove } = ORG_MEMBER_PERMISSIONS[OrgMemberKind.Group];
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      scope: OrganizationActionScope.ChildOrganization
    });
    permission.assert({ action: remove, subject });

    const group = await this.findVisibleGroup(actor, groupId);
    OrgLevel.of(actor.org).assertGroupIsUnlinkable(group);
    await this.assertCanLinkRootGroups(actor);

    const current = await this.groupService.findGroupMembership(orgScopeOf(actor), groupId);
    const held = await this.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: current ? Membership.boundedSlugsOf(current.roles) : [],
      ignoreUnresolvedRoles: true
    });
    permission.assertOutranks({
      actions: remove,
      subject,
      held,
      message: "Failed to remove a more privileged group from the organization"
    });
    if (!current) throw new RuleViolationError({ message: "Group doesn't have membership" });

    return { group: { id: group.id, name: group.name } };
  }

  async getGroup({ actor, groupId }: TGetOrgGroupInput): Promise<TGroupMembershipView> {
    await this.assertCanRead(actor);
    const membership = await this.groupService.findGroupMembership(orgScopeOf(actor), groupId);
    if (!membership) throw new EntityNotFoundError({ message: "Group membership not found" });
    return membership;
  }

  async listGroups({ actor, filter }: TListOrgGroupsInput) {
    await this.assertCanRead(actor);
    return this.groupService.listGroupMemberships(orgScopeOf(actor), filter);
  }

  async authorizeUserUpdate({
    actor,
    orgId,
    membershipId,
    role,
    isActive,
    metadata,
    assertTarget
  }: TAuthorizeUserUpdateInput): Promise<TOrgMemberChange> {
    const { subject, edit, grantPrivileges } = ORG_MEMBER_PERMISSIONS[OrgMemberKind.User];
    const permission = await this.orgPermissionService.getOrgPermission({ actor, orgId });
    permission.assert({ action: edit, subject });

    const membership = await this.membershipService.getMemberById(membershipId);
    if (
      !membership ||
      membership.actor.type !== ActorType.USER ||
      !membership.isInScope({ scope: AccessScope.Organization, orgId: actor.org.id })
    ) {
      throw membershipNotFound(membershipId);
    }
    await assertTarget?.({ userId: membership.actor.id });

    const targetOps: { action: typeof edit; message: string }[] = [];
    if (role !== undefined || metadata !== undefined) {
      targetOps.push({
        action: grantPrivileges,
        message: "Failed to change the roles or attributes of this org member"
      });
    }
    if (isActive !== undefined) {
      targetOps.push({ action: edit, message: "Failed to change the activation status of this org member" });
    }
    if (targetOps.length) {
      const held = await this.orgPermissionService.getOrgPermissionByRoles({
        orgId,
        roles: membership.boundedRoleSlugs(),
        ignoreUnresolvedRoles: true
      });
      targetOps.forEach(({ action, message }) =>
        permission.assertOutranks({ actions: action, subject, held, message })
      );
    }

    let customRoleIds: ReadonlyMap<string, string> = new Map();
    if (role && !OrgRoles.isBuiltInRole(role)) {
      const [resolved] = await this.roleService.resolveRoles({
        owner: { orgId },
        slugs: [role],
        builtInSlugs: OrgRoles.builtInSlugs,
        ignoreUnresolvedRoles: true
      });
      if (!resolved?.role)
        throw new RuleViolationError({ name: "UpdateMembership", message: "Organization role not found" });
      const plan = await this.licenseService.getPlan(orgId);
      if (!plan.has(PlanFeature.Rbac)) {
        throw new RuleViolationError({
          message: "Failed to assign custom role due to RBAC restriction. Upgrade plan to assign custom role to member."
        });
      }
      customRoleIds = new Map([[role, resolved.role.id]]);
    }

    if (role && OrgRoles.rolesNeedingBounds([{ role }]).length) {
      permission.assertCanGrant({
        actions: grantPrivileges,
        subject,
        roles: await this.orgPermissionService.getOrgPermissionByRoles({ orgId, roles: [role] }),
        message: "Failed to assign the requested role to an org member"
      });
    }

    const keepsActiveAdmin = role === OrgRoles.retainAdminIn(orgId).role && isActive !== false;
    const changesNoRoleOrActivation = role === undefined && (isActive === undefined || isActive === true);
    return {
      orgId,
      membershipId,
      actor: membership.actor,
      roles: role ? { roles: [{ role, isTemporary: false }], customRoleIds } : undefined,
      isActive,
      attributes: metadata,
      mustRetainAdmin: !keepsActiveAdmin && !changesNoRoleOrActivation
    };
  }

  async authorizeUserRemoval({ actor, orgId, membershipIds }: TAuthorizeUserRemovalInput): Promise<void> {
    const { subject, delete: remove } = ORG_MEMBER_PERMISSIONS[OrgMemberKind.User];
    const permission = await this.orgPermissionService.getOrgPermission({ actor, orgId });
    permission.assert({ action: remove, subject });

    const found = await this.membershipService.getMembersByIds(
      { scope: AccessScope.Organization, orgId },
      membershipIds,
      {
        actorType: ActorType.USER
      }
    );
    const foundIds = new Set(found.map((membership) => membership.id));
    const missing = membershipIds.filter((id) => !foundIds.has(id));
    if (missing.length) throw membershipNotFound(missing.join("', '"));

    const held = await this.orgPermissionService.getOrgPermissionByRoles({
      orgId,
      roles: [...new Set(found.flatMap((membership) => membership.boundedRoleSlugs()))],
      ignoreUnresolvedRoles: true
    });
    permission.assertOutranks({
      actions: remove,
      subject,
      held,
      message: "Failed to remove this member from the organization"
    });
  }

  async authorizeIdentityAdd({
    actor,
    identityId,
    roles,
    assertIdentity
  }: TAuthorizeIdentityAddInput): Promise<TOrgMemberAddition> {
    const identity = Actor.identity(identityId);
    Membership.assertValidRoles(identity, roles);

    const { subject, create, grantPrivileges } = ORG_MEMBER_PERMISSIONS[OrgMemberKind.Identity];
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      scope: OrganizationActionScope.ChildOrganization
    });
    permission.assert({ action: create, subject });
    await assertIdentity();
    const requested = await this.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: OrgRoles.rolesNeedingBounds(roles).map((role) => role.role)
    });
    permission.assertCanGrant({
      actions: grantPrivileges,
      subject,
      roles: requested,
      message: "Failed to update identity org membership"
    });

    const customRoleIds = await this.membershipService.resolveRoles({
      scope: orgScopeOf(actor),
      actor: identity,
      roles,
      builtInRoles: OrgRoles.builtInSlugs,
      plan: await this.planFlags(actor.org.id, roles)
    });
    return { orgId: actor.org.id, actor: identity, roles, customRoleIds };
  }

  async authorizeIdentityUpdate({
    actor,
    identityId,
    roles,
    isActive,
    assertIdentity
  }: TAuthorizeIdentityUpdateInput): Promise<TOrgMemberChange> {
    const identity = Actor.identity(identityId);
    const { subject, edit, grantPrivileges } = ORG_MEMBER_PERMISSIONS[OrgMemberKind.Identity];
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: edit, subject });

    const requested = await this.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: OrgRoles.rolesNeedingBounds(roles).map((role) => role.role)
    });
    const current = await this.membershipService.getMember(orgScopeOf(actor), identity);
    const held = await this.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: current ? current.boundedRoleSlugs() : [],
      ignoreUnresolvedRoles: true
    });
    permission.assertOutranks({
      actions: grantPrivileges,
      subject,
      held,
      message: "Failed to change the roles of a more privileged identity"
    });
    permission.assertCanGrant({
      actions: grantPrivileges,
      subject,
      roles: requested,
      message: "Failed to update identity org membership"
    });
    await assertIdentity();

    // Clients rely on this refusal order: plan, then the role rules, then whether the identity is a member.
    const plan = await this.planFlags(actor.org.id, roles);
    Membership.assertPlanAllowsRoles(identity, roles, OrgRoles.builtInSlugs, plan);
    Membership.assertValidRoles(identity, roles);
    if (!current) throw new RuleViolationError({ message: "Identity doesn't have membership" });

    const customRoleIds = await this.membershipService.resolveRoles({
      scope: orgScopeOf(actor),
      actor: identity,
      roles,
      builtInRoles: OrgRoles.builtInSlugs,
      plan
    });
    return {
      orgId: actor.org.id,
      membershipId: current.id,
      actor: identity,
      roles: { roles, customRoleIds },
      isActive,
      mustRetainAdmin: false
    };
  }

  async authorizeIdentityRemoval({
    actor,
    identityId,
    assertIdentity
  }: TAuthorizeIdentityRemovalInput): Promise<{ membershipId: string }> {
    const identity = Actor.identity(identityId);
    const { subject, delete: remove } = ORG_MEMBER_PERMISSIONS[OrgMemberKind.Identity];
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      scope: OrganizationActionScope.ChildOrganization
    });
    permission.assert({ action: remove, subject });
    await assertIdentity();

    const current = await this.membershipService.getMember(orgScopeOf(actor), identity);
    const held = await this.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: current ? current.boundedRoleSlugs() : [],
      ignoreUnresolvedRoles: true
    });
    permission.assertOutranks({
      actions: remove,
      subject,
      held,
      message: "Failed to remove a more privileged identity from the organization"
    });

    if (!current) throw new RuleViolationError({ message: "Identity doesn't have membership" });
    if (identityId === actor.principal.id) {
      throw new RuleViolationError({ message: "You can't delete your own membership" });
    }
    return { membershipId: current.id };
  }

  within(tx: TTransaction): TOrgMembershipTransaction {
    const memberships = this.membershipService.within(tx);
    return {
      addMember: async ({ orgId, actor, roles, customRoleIds, status, inviteEmail }) => {
        const {
          added: [membership]
        } = await memberships.addMembers({
          scope: { scope: AccessScope.Organization, orgId },
          actors: [actor],
          roles,
          customRoleIds,
          status,
          inviteEmails: inviteEmail ? new Map([[actor.id, inviteEmail]]) : undefined,
          ifAlreadyMember: "refuse"
        });
        return membership.toJSON();
      },
      applyChange: async ({ orgId, membershipId, actor, roles, isActive, attributes, mustRetainAdmin }) => {
        const { wasActive, membership } = await memberships.changeMembership({
          membershipId,
          roles,
          isActive,
          mustRetainRole: mustRetainAdmin ? OrgRoles.retainAdminIn(orgId) : undefined
        });
        if (attributes && actor.isPrincipalActor()) await memberships.replaceAttributes({ orgId, actor, attributes });
        return { wasActive, membership: membership.toJSON() };
      },
      unlinkGroup: async ({ orgId, groupId, projectIds }) => {
        const group = Actor.group(groupId);
        for (const projectId of projectIds) {
          // eslint-disable-next-line no-await-in-loop
          await memberships.removeMembers({ scope: { scope: AccessScope.Project, orgId, projectId }, actors: [group] });
        }
        await memberships.removeMembers({ scope: { scope: AccessScope.Organization, orgId }, actors: [group] });
      },
      removeUsers: async ({ orgId, membershipIds, subOrgIds, removedByUserId }) => {
        const { removed } = await memberships.removeMembers({
          scope: { scope: AccessScope.Organization, orgId },
          membershipIds,
          mustRetainRole: OrgRoles.retainAdminIn(orgId)
        });
        const users = removed.map((membership) => membership.actor).filter((actor) => actor.type === ActorType.USER);
        const userIds = users.map((user) => user.id);
        if (removedByUserId && userIds.includes(removedByUserId)) {
          throw new RuleViolationError({ message: "You cannot remove yourself from an organization" });
        }
        if (users.length) {
          for (const subOrgId of subOrgIds) {
            // An org's removal event covers its sub-orgs: the reconcile consumer expands it to them.
            // eslint-disable-next-line no-await-in-loop
            await memberships.removeMembers({
              scope: { scope: AccessScope.Organization, orgId: subOrgId },
              actors: users,
              emitRemovalEvent: false
            });
          }
          // Only groups these orgs own: a root group linked into a sub-org belongs to the root org, so removal from
          // the sub-org must not take the user out of it.
          await memberships.removeFromOrgOwnedGroups({ orgIds: [orgId, ...subOrgIds], userIds, identityIds: [] });
        }
        return { removed: removed.map((membership) => membership.toJSON()), userIds };
      }
    };
  }

  private async assertCanRead(actor: TActorContext) {
    const { subject, read } = ORG_MEMBER_PERMISSIONS[OrgMemberKind.Group];
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: read, subject });
  }

  // Groups live in the root org, so the actor's root org permission decides.
  private async assertCanLinkRootGroups(actor: TActorContext) {
    // A sub-org's plan is its root's, so the actor's audit configuration holds for the root too.
    const rootActor: TActorContext = {
      ...(await this.actorContextService.forPrincipal({ principal: actor.principal, orgId: actor.org.rootOrgId })),
      audit: actor.audit
    };
    const rootPermission = await this.orgPermissionService.getOrgPermission({ actor: rootActor });
    rootPermission.assert({
      action: OrgPermissionSubOrgActions.LinkGroup,
      subject: OrgPermissionSubjects.SubOrganization
    });
  }

  private async findVisibleGroup(actor: TActorContext, groupId: string) {
    const [group] = await this.groupService.findGroupsByIds({ ids: [groupId] });
    if (!group || !OrgLevel.of(actor.org).isGroupVisible(group)) {
      throw new EntityNotFoundError({ message: `Group with ID '${groupId}' not found` });
    }
    return group;
  }

  // Only custom roles depend on the plan, so skip the read otherwise.
  private async planFlags(orgId: string, roles: TRoleInput[]): Promise<TMembershipPlanFlags> {
    if (roles.every((role) => OrgRoles.isBuiltInRole(role.role))) {
      return { customRoles: false, temporaryAccess: true };
    }
    const plan = await this.licenseService.getPlan(orgId);
    return { customRoles: plan.has(PlanFeature.Rbac), temporaryAccess: true };
  }
}

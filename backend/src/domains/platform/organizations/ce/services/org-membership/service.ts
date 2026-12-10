import { AccessScope, OrganizationActionScope, OrgMembershipStatus } from "@app/db/schemas";
import { Actor, TActorContext, TActorContextBase } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction } from "@app/domains/lib/transactions";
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
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { OrgLevel } from "../../models/org-level";
import { OrgRoles } from "../../models/org-roles";
import {
  ORG_MEMBER_PERMISSIONS,
  OrgMemberKind,
  OrgPermissionSubjects,
  OrgPermissionSubOrgActions
} from "../../models/permissions/org-permission-set";
import { TActorContextService } from "../actor-context/service";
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

export type TAuthorizeIdentityUpdateInput = {
  actor: TActorContext;
  identityId: string;
  roles: TRoleInput[];
  isActive?: boolean;
  assertIdentity: TActorCheck;
  // Undefined when the identity doesn't exist; the later checks refuse it then.
  findIdentityOrgId: () => Promise<string | undefined>;
};

export type TAuthorizeIdentityRemovalInput = {
  actor: TActorContext;
  identityId: string;
  assertIdentity: TActorCheck;
};

export type TAssertCanManageIdentityInput = {
  actor: TActorContext;
  identityOrgId: string;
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
  // A root identity linked into a sub-org is changed or unlinked only with link-identity on the actor's root org role.
  assertCanManageIdentity(input: TAssertCanManageIdentityInput): Promise<void>;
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

const membershipNotFound = (membershipId: string) =>
  new EntityNotFoundError({ message: `Organization membership with ID '${membershipId}' not found` });

export class OrgMembershipService implements TOrgMembershipService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly actorContextService: TActorContextService<TActorContextBase>,
    private readonly licenseService: TLicenseService,
    private readonly membershipService: TMembershipService,
    private readonly groupService: TGroupService,
    private readonly roleService: TRoleService
  ) {}

  async addGroup({ actor, groupId, roles }: TAddOrgGroupInput): Promise<{ group: TOrgGroupMember }> {
    const groupRef = Actor.group(groupId);
    Membership.assertValidRoles(groupRef, roles);

    const level = OrgLevel.of(actor.org);
    level.assertCanLinkGroups();
    await this.assertCanLinkFromRoot(actor, OrgPermissionSubOrgActions.LinkGroup);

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
    if (level.isLinkedFromRoot(group)) await this.assertCanLinkFromRoot(actor, OrgPermissionSubOrgActions.LinkGroup);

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
    await this.assertCanLinkFromRoot(actor, OrgPermissionSubOrgActions.LinkGroup);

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
    await this.assertCanLinkFromRoot(actor, OrgPermissionSubOrgActions.LinkIdentity);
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
    assertIdentity,
    findIdentityOrgId
  }: TAuthorizeIdentityUpdateInput): Promise<TOrgMemberChange> {
    const identity = Actor.identity(identityId);
    const { subject, edit, grantPrivileges } = ORG_MEMBER_PERMISSIONS[OrgMemberKind.Identity];
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: edit, subject });
    const identityOrgId = await findIdentityOrgId();
    if (identityOrgId) await this.assertCanManageIdentity({ actor, identityOrgId });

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
    await this.assertCanLinkFromRoot(actor, OrgPermissionSubOrgActions.LinkIdentity);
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

    if (!current) throw new EntityNotFoundError({ message: "Identity doesn't have membership" });
    if (identityId === actor.principal.id) {
      throw new RuleViolationError({ message: "You can't delete your own membership" });
    }
    return { membershipId: current.id };
  }

  async assertCanManageIdentity({ actor, identityOrgId }: TAssertCanManageIdentityInput): Promise<void> {
    if (OrgLevel.of(actor.org).isLinkedFromRoot({ orgId: identityOrgId })) {
      await this.assertCanLinkFromRoot(actor, OrgPermissionSubOrgActions.LinkIdentity);
    }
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

  // Linked groups and identities live in the root org, so the actor's root org permission decides.
  private async assertCanLinkFromRoot(
    actor: TActorContext,
    action: OrgPermissionSubOrgActions.LinkGroup | OrgPermissionSubOrgActions.LinkIdentity
  ) {
    // A sub-org's plan is its root's, so the actor's audit configuration holds for the root too.
    const rootActor: TActorContext = {
      ...(await this.actorContextService.forPrincipal({ principal: actor.principal, orgId: actor.org.rootOrgId })),
      audit: actor.audit
    };
    const rootPermission = await this.orgPermissionService.getOrgPermission({ actor: rootActor });
    rootPermission.assert({ action, subject: OrgPermissionSubjects.SubOrganization });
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

import { AccessScope, OrganizationActionScope, OrgMembershipStatus } from "@app/db/schemas";
import { Actor, TActorContext, TActorContextBase } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import {
  Membership,
  TemporaryAccess,
  TGroupMembershipFilter,
  TGroupMembershipRoleView,
  TGroupMembershipView,
  TGroupService,
  TMembershipPlanFlags,
  TMembershipRecord,
  TMembershipService,
  TRoleInput,
  TRoleService
} from "@app/domains/platform/access-control/ce/module";
import { PlanFeature, PlanLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { OrgRoles } from "../../models/org-roles";
import { Organization } from "../../models/organization";
import {
  ORG_MEMBER_PERMISSIONS,
  OrgMemberKind,
  OrgPermissionSubjects,
  OrgPermissionSubOrgActions
} from "../../models/permissions/org-permission-set";
import { TActorContextService } from "../actor-context/service";
import { TOrganizationsStores } from "../dependencies";
import { TOrgPermissionService, TOrgRolePermission } from "../org-permission/service";

export type TOrgGroupMember = { id: string; name: string };

export type TAddOrgGroupInput = { actor: TActorContext; groupId: string; roles: TRoleInput[] };

export type TUpdateOrgGroupInput = { actor: TActorContext; groupId: string; roles: TRoleInput[] };

export type TGetOrgGroupInput = { actor: TActorContext; groupId: string };

export type TListOrgGroupsInput = { actor: TActorContext; filter: TGroupMembershipFilter };

// A check only the actor's owner can make (an identity's org, a caller updating itself), run at the point legacy ran
// it, so refusals keep their order. Whatever it throws reaches the caller unchanged.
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

// An authorized change to an org member, applied in the caller's transaction (OrgMembershipTransaction).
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
  // Users only: invited until they accept, or accepted at once, and the address the invite went to.
  status?: OrgMembershipStatus;
  inviteEmail?: string;
};

export type TAddUserMemberInput = {
  orgId: string;
  userId: string;
  status: OrgMembershipStatus;
  inviteEmail?: string;
  // Refuses a membership the user already holds that is inactive.
  refuseInactive?: boolean;
  // Checks a new membership against the plan's seats, naming the provisioning method in the refusal. The count is read
  // before the transaction and not locked, so two sign-ins at the cap can both get in, as SSO provisioning always has.
  seatCheckVia?: string;
  // Replaces the user's org attributes, whether or not the membership is new.
  attributes?: { key: string; value: string }[];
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

// Org membership management for every kind of member: who may change it (the org's permission for that kind), the
// privilege boundary, and the org's rules. Access Control stores the rows. Groups first; users and identities move here
// when User Accounts and Machine Identities hand it their actors.
export type TOrgMembershipService = {
  // Links a root org's group into the actor's sub-org.
  addGroup(input: TAddOrgGroupInput): Promise<{ group: TOrgGroupMember }>;
  updateGroup(input: TUpdateOrgGroupInput): Promise<{ group: TOrgGroupMember }>;
  getGroup(input: TGetOrgGroupInput): Promise<TGroupMembershipView>;
  listGroups(input: TListOrgGroupsInput): Promise<{ memberships: TGroupMembershipView[]; totalCount: number }>;
  // Users and identities: the org decides who may change them and what the change may grant; the caller, which still
  // owns the transaction (PAM sessions, token revocation markers), applies it through within(tx).
  authorizeUserUpdate(input: TAuthorizeUserUpdateInput): Promise<TOrgMemberChange>;
  authorizeUserRemoval(input: TAuthorizeUserRemovalInput): Promise<void>;
  authorizeIdentityAdd(input: TAuthorizeIdentityAddInput): Promise<TOrgMemberAddition>;
  authorizeIdentityUpdate(input: TAuthorizeIdentityUpdateInput): Promise<TOrgMemberChange>;
  // Returns the identity's membership id.
  authorizeIdentityRemoval(input: TAuthorizeIdentityRemovalInput): Promise<{ membershipId: string }>;
  // Adds the user to the org with the org's default role unless it is already a member, in its own transaction, for
  // sign-ins that provision their account. Returns whether it added one.
  addUserMember(input: TAddUserMemberInput): Promise<{ added: boolean }>;
  within(tx: TTransaction): TOrgMembershipTransaction;
};

export type TOrgMembershipTransaction = {
  // Refuses an actor that is already a member. Returns the membership written.
  addMember(addition: TOrgMemberAddition): Promise<TMembershipRecord>;
  // Returns whether the membership was active before the change, read under its row lock, and the membership after it.
  applyChange(change: TOrgMemberChange): Promise<{ wasActive: boolean; membership: TMembershipRecord }>;
  // Unlinks a group from the org: its org membership and its rows in these projects of the org. Resource rows and the
  // legacy cleanup hanging off them stay with the caller.
  unlinkGroup(input: { orgId: string; groupId: string; projectIds: string[] }): Promise<void>;
};

const orgScopeOf = (actor: TActorContext) => ({ scope: AccessScope.Organization as const, orgId: actor.org.id });

const toBoundsTargets = (rolePermissions: TOrgRolePermission[]) =>
  rolePermissions.map(({ permission, role }) => ({ permission, roleSlug: role?.slug }));

// The roles a membership holds now, by slug, for comparing it against the actor's own permission.
const heldRoleSlugs = (roles: TGroupMembershipRoleView[]) => [
  ...new Set(
    OrgRoles.rolesNeedingBounds(
      roles
        .filter((role) => TemporaryAccess.restore(role).isActive())
        .map((role) => ({ role: role.customRoleSlug || role.role }))
    ).map((role) => role.role)
  )
];

const heldSlugsOf = (membership: Membership) => [
  ...new Set(
    OrgRoles.rolesNeedingBounds(membership.activeRoles().map((assignment) => ({ role: assignment.effectiveSlug }))).map(
      (role) => role.role
    )
  )
];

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
    private readonly transactionRunner: TTransactionRunner<TOrganizationsStores>
  ) {}

  async addUserMember({
    orgId,
    userId,
    status,
    inviteEmail,
    refuseInactive,
    seatCheckVia,
    attributes
  }: TAddUserMemberInput): Promise<{ added: boolean }> {
    const plan = seatCheckVia ? await this.licenseService.getPlan(orgId) : null;
    const seatUsage = plan?.isLimited(PlanLimit.Identities) ? await this.licenseService.getSeatUsage(orgId) : null;
    const user = Actor.user(userId);
    const scope = { scope: AccessScope.Organization as const, orgId };
    return this.transactionRunner.run(async ({ stores, tx }) => {
      const memberships = this.membershipService.within(tx);
      const existing = await memberships.findMember(scope, user);
      if (existing && refuseInactive && !existing.isActive) {
        throw new PermissionDeniedError({ message: "User organization membership is inactive" });
      }
      if (!existing) {
        const defaultRole = await stores.organizationStore.findDefaultMembershipRole(orgId);
        if (!defaultRole) throw new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });
        if (plan && seatUsage) seatUsage.assertAvailable(plan, seatCheckVia);
        // The default role is stored as a custom role's id, so it needs no slug lookup or plan check: the org's
        // settings accepted it when it was set.
        const customRoleIds = OrgRoles.isBuiltInRole(defaultRole)
          ? new Map<string, string>()
          : new Map([[defaultRole, defaultRole]]);
        await memberships.addMembers({
          scope,
          actors: [user],
          roles: [{ role: defaultRole, isTemporary: false }],
          customRoleIds,
          status,
          inviteEmails: inviteEmail ? new Map([[userId, inviteEmail]]) : undefined,
          ifAlreadyMember: "skip"
        });
      }
      if (attributes) await memberships.replaceAttributes({ orgId, actor: user, attributes });
      return { added: !existing };
    });
  }

  async addGroup({ actor, groupId, roles }: TAddOrgGroupInput): Promise<{ group: TOrgGroupMember }> {
    const groupRef = Actor.group(groupId);
    Membership.assertValidRoles(groupRef, roles);

    const level = Organization.fromActorOrg(actor.org);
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
    requested.forEach(({ permission: target }) =>
      permission.assertBounds({
        actions: grantPrivileges,
        subject,
        targets: [{ permission: target }],
        message: "Failed to link group to sub-organization"
      })
    );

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

    const level = Organization.fromActorOrg(actor.org);
    const group = await this.findVisibleGroup(actor, groupId);
    if (level.isLinkedFromRoot(group)) await this.assertCanLinkRootGroups(actor);

    const requested = await this.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: OrgRoles.rolesNeedingBounds(roles).map((role) => role.role)
    });
    const current = await this.groupService.findGroupMembership(orgScopeOf(actor), groupId);
    const held = await this.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: current ? heldRoleSlugs(current.roles) : [],
      ignoreUnresolvedRoles: true
    });
    permission.assertBounds({
      actions: grantPrivileges,
      subject,
      targets: toBoundsTargets(held),
      message: "Failed to change the roles of a more privileged group"
    });
    requested.forEach(({ permission: target }) =>
      permission.assertBounds({
        actions: grantPrivileges,
        subject,
        targets: [{ permission: target }],
        message: "Failed to create group org membership"
      })
    );

    // Legacy order: plan, then the role rules, then whether the group is a member.
    const plan = await this.planFlags(actor.org.id, roles);
    Membership.assertPlanAllowsRoles(Actor.group(groupId), roles, OrgRoles.builtInSlugs, plan);
    Membership.assertValidRoles(Actor.group(groupId), roles);

    const membership = await this.membershipService.getMember(orgScopeOf(actor), Actor.group(groupId));
    if (!membership) throw new RuleViolationError({ message: "Group doesn't have membership" });

    await this.membershipService.changeMembership({
      membershipId: membership.id,
      roles,
      builtInRoles: OrgRoles.builtInSlugs,
      plan
    });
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
      const held = toBoundsTargets(
        await this.orgPermissionService.getOrgPermissionByRoles({
          orgId,
          roles: heldSlugsOf(membership),
          ignoreUnresolvedRoles: true
        })
      );
      targetOps.forEach(({ action, message }) =>
        permission.assertBounds({ actions: action, subject, targets: held, message })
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
      const requested = toBoundsTargets(
        await this.orgPermissionService.getOrgPermissionByRoles({ orgId, roles: [role] })
      );
      permission.assertBounds({
        actions: grantPrivileges,
        subject,
        targets: requested,
        message: "Failed to assign the requested role to an org member"
      });
    }

    const keepsActiveAdmin = role === OrgRoles.mustRetainRole.role && isActive !== false;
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

    const held = toBoundsTargets(
      await this.orgPermissionService.getOrgPermissionByRoles({
        orgId,
        roles: [...new Set(found.flatMap(heldSlugsOf))],
        ignoreUnresolvedRoles: true
      })
    );
    permission.assertBounds({
      actions: remove,
      subject,
      targets: held,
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
    requested.forEach(({ permission: target }) =>
      permission.assertBounds({
        actions: grantPrivileges,
        subject,
        targets: [{ permission: target }],
        message: "Failed to update identity org membership"
      })
    );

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
      roles: current ? heldSlugsOf(current) : [],
      ignoreUnresolvedRoles: true
    });
    permission.assertBounds({
      actions: grantPrivileges,
      subject,
      targets: toBoundsTargets(held),
      message: "Failed to change the roles of a more privileged identity"
    });
    requested.forEach(({ permission: target }) =>
      permission.assertBounds({
        actions: grantPrivileges,
        subject,
        targets: [{ permission: target }],
        message: "Failed to update identity org membership"
      })
    );
    await assertIdentity();

    // Legacy order: plan, then the role rules, then whether the identity is a member.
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
      roles: current ? heldSlugsOf(current) : [],
      ignoreUnresolvedRoles: true
    });
    permission.assertBounds({
      actions: remove,
      subject,
      targets: toBoundsTargets(held),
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
      }
    };
  }

  private async assertCanRead(actor: TActorContext) {
    const { subject, read } = ORG_MEMBER_PERMISSIONS[OrgMemberKind.Group];
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: read, subject });
  }

  // Groups live in the root org, so linking one into a sub-org is decided by the actor's root org permission.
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
    if (!group || !Organization.fromActorOrg(actor.org).isGroupVisible(group)) {
      throw new EntityNotFoundError({ message: `Group with ID '${groupId}' not found` });
    }
    return group;
  }

  // Read only when a role isn't built in, the one case the plan decides.
  private async planFlags(orgId: string, roles: TRoleInput[]): Promise<TMembershipPlanFlags> {
    if (roles.every((role) => OrgRoles.isBuiltInRole(role.role))) {
      return { customRoles: false, temporaryAccess: true };
    }
    const plan = await this.licenseService.getPlan(orgId);
    return { customRoles: plan.has(PlanFeature.Rbac), temporaryAccess: true };
  }
}

import { AccessScope, OrganizationActionScope } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import {
  ActorRef,
  Membership,
  TemporaryAccess,
  TGroupMembershipFilter,
  TGroupMembershipRoleView,
  TGroupMembershipView,
  TGroupService,
  TMembershipPlanFlags,
  TMembershipService,
  TRoleInput
} from "@app/domains/platform/access-control/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";

import { OrgMemberKind, OrgMemberRules } from "../../models/org-member-rules";
import { OrgPermissionSubjects, OrgPermissionSubOrgActions } from "../../models/permissions/org-permission-set";
import { TActorContextService } from "../actor-context/service";
import { TOrgPermissionService, TOrgRolePermission } from "../org-permission/service";

export type TOrgGroupMember = { id: string; name: string };

export type TAddOrgGroupInput = { actor: TActorContext; groupId: string; roles: TRoleInput[] };

export type TUpdateOrgGroupInput = { actor: TActorContext; groupId: string; roles: TRoleInput[] };

export type TGetOrgGroupInput = { actor: TActorContext; groupId: string };

export type TListOrgGroupsInput = { actor: TActorContext; filter: TGroupMembershipFilter };

// Org membership management for every kind of member: who may change it (the org's permission for that kind), the
// privilege boundary, and the org's rules. Access Control stores the rows. Groups first; users and identities move here
// when User Accounts and Machine Identities hand it their actors.
export type TOrgMembershipService = {
  // Links a root org's group into the actor's sub-org.
  addGroup(input: TAddOrgGroupInput): Promise<{ group: TOrgGroupMember }>;
  updateGroup(input: TUpdateOrgGroupInput): Promise<{ group: TOrgGroupMember }>;
  getGroup(input: TGetOrgGroupInput): Promise<TGroupMembershipView>;
  listGroups(input: TListOrgGroupsInput): Promise<{ memberships: TGroupMembershipView[]; totalCount: number }>;
};

const orgScopeOf = (actor: TActorContext) => ({ scope: AccessScope.Organization as const, orgId: actor.org.id });

const levelOf = (actor: TActorContext) => ({ orgId: actor.org.id, rootOrgId: actor.org.rootOrgId });

const toBoundsTargets = (rolePermissions: TOrgRolePermission[]) =>
  rolePermissions.map(({ permission, role }) => ({ permission, roleSlug: role?.slug }));

// The roles a membership holds now, by slug, for comparing it against the actor's own permission.
const heldRoleSlugs = (roles: TGroupMembershipRoleView[]) => [
  ...new Set(
    OrgMemberRules.rolesNeedingBounds(
      roles
        .filter((role) => TemporaryAccess.restore(role).isActive())
        .map((role) => ({ role: role.customRoleSlug || role.role }))
    ).map((role) => role.role)
  )
];

export class OrgMembershipService implements TOrgMembershipService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly actorContextService: TActorContextService,
    private readonly licenseService: TLicenseService,
    private readonly membershipService: TMembershipService,
    private readonly groupService: TGroupService
  ) {}

  async addGroup({ actor, groupId, roles }: TAddOrgGroupInput): Promise<{ group: TOrgGroupMember }> {
    const groupRef = ActorRef.group(groupId);
    Membership.assertValidRoles(groupRef, roles);

    const level = levelOf(actor);
    OrgMemberRules.assertCanLinkGroups(level);
    await this.assertCanLinkRootGroups(actor);

    const { subject, create, grantPrivileges } = OrgMemberRules.permissionsFor(OrgMemberKind.Group);
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      scope: OrganizationActionScope.ChildOrganization
    });
    permission.assert({ action: create, subject });

    const group = await this.findVisibleGroup(actor, groupId);
    OrgMemberRules.assertGroupIsLinkable(level, group);

    const requested = await this.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: OrgMemberRules.rolesNeedingBounds(roles).map((role) => role.role)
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
      builtInRoles: OrgMemberRules.builtInRoles,
      plan: await this.planFlags(actor.org.id, roles),
      ifAlreadyMember: "refuse"
    });
    return { group: { id: group.id, name: group.name } };
  }

  async updateGroup({ actor, groupId, roles }: TUpdateOrgGroupInput): Promise<{ group: TOrgGroupMember }> {
    const { subject, edit, grantPrivileges } = OrgMemberRules.permissionsFor(OrgMemberKind.Group);
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: edit, subject });

    const level = levelOf(actor);
    const group = await this.findVisibleGroup(actor, groupId);
    if (OrgMemberRules.isLinkedFromRoot(level, group)) await this.assertCanLinkRootGroups(actor);

    const requested = await this.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: OrgMemberRules.rolesNeedingBounds(roles).map((role) => role.role)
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
    Membership.assertPlanAllowsRoles(ActorRef.group(groupId), roles, OrgMemberRules.builtInRoles, plan);
    Membership.assertValidRoles(ActorRef.group(groupId), roles);

    const membership = await this.membershipService.getMember(orgScopeOf(actor), ActorRef.group(groupId));
    if (!membership) throw new RuleViolationError({ message: "Group doesn't have membership" });

    await this.membershipService.changeMembership({
      membershipId: membership.id,
      roles,
      builtInRoles: OrgMemberRules.builtInRoles,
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

  private async assertCanRead(actor: TActorContext) {
    const { subject, read } = OrgMemberRules.permissionsFor(OrgMemberKind.Group);
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: read, subject });
  }

  // Groups live in the root org, so linking one into a sub-org is decided by the actor's root org permission.
  private async assertCanLinkRootGroups(actor: TActorContext) {
    const rootActor = await this.actorContextService.forPrincipal({
      principal: actor.principal,
      orgId: actor.org.rootOrgId
    });
    const rootPermission = await this.orgPermissionService.getOrgPermission({ actor: rootActor });
    rootPermission.assert({
      action: OrgPermissionSubOrgActions.LinkGroup,
      subject: OrgPermissionSubjects.SubOrganization
    });
  }

  private async findVisibleGroup(actor: TActorContext, groupId: string) {
    const [group] = await this.groupService.findGroupsByIds({ ids: [groupId] });
    if (!group || !OrgMemberRules.isGroupVisible(levelOf(actor), group)) {
      throw new EntityNotFoundError({ message: `Group with ID '${groupId}' not found` });
    }
    return group;
  }

  // Read only when a role isn't built in, the one case the plan decides.
  private async planFlags(orgId: string, roles: TRoleInput[]): Promise<TMembershipPlanFlags> {
    if (roles.every((role) => OrgMemberRules.isBuiltInRole(role.role))) {
      return { customRoles: false, temporaryAccess: true };
    }
    const plan = await this.licenseService.getPlan(orgId);
    return { customRoles: plan.has(PlanFeature.Rbac), temporaryAccess: true };
  }
}

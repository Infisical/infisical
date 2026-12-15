import { AccessScope, OrganizationActionScope } from "@app/db/schemas";
import { Actor, TActorContext, TActorContextBase } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction } from "@app/domains/lib/transactions";
import {
  Membership,
  TGroupMembershipFilter,
  TGroupMembershipView,
  TGroupService,
  TMembershipService,
  TRoleInput
} from "@app/domains/platform/access-control/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";

import { OrgLevel } from "../../models/org-level";
import { OrgRoles } from "../../models/org-roles";
import {
  ORG_MEMBER_PERMISSIONS,
  OrgMemberKind,
  OrgPermissionSubjects,
  OrgPermissionSubOrgActions
} from "../../models/permissions/org-permission-set";
import { TActorContextService } from "../actor-context/service";
import { orgPlanFlags, orgScopeOf } from "../helpers/org-members";
import { TOrgPermissionService } from "../org-permission/service";

export type TOrgGroupMember = { id: string; name: string };

export type TAddOrgGroupInput = { actor: TActorContext; groupId: string; roles: TRoleInput[] };

export type TUpdateOrgGroupInput = { actor: TActorContext; groupId: string; roles: TRoleInput[] };

export type TGetOrgGroupInput = { actor: TActorContext; groupId: string };

export type TListOrgGroupsInput = { actor: TActorContext; filter: TGroupMembershipFilter };

// Who may change an org's group members, the privilege boundary and the org's rules. Access Control stores the rows.
export type TOrgGroupMembershipService = {
  // Links a root org's group into the actor's sub-org.
  addGroup(input: TAddOrgGroupInput): Promise<{ group: TOrgGroupMember }>;
  updateGroup(input: TUpdateOrgGroupInput): Promise<{ group: TOrgGroupMember }>;
  getGroup(input: TGetOrgGroupInput): Promise<TGroupMembershipView>;
  listGroups(input: TListOrgGroupsInput): Promise<{ memberships: TGroupMembershipView[]; totalCount: number }>;
  // Unlinking a root org's group from the actor's sub-org only decides. The caller owns the tx (legacy resource
  // cleanup) and applies with within(tx).unlinkGroup.
  authorizeGroupUnlink(input: TGetOrgGroupInput): Promise<{ group: TOrgGroupMember }>;
  within(tx: TTransaction): TOrgGroupMembershipTransaction;
};

export type TOrgGroupMembershipTransaction = {
  // Removes the group's org membership and its rows in these projects. Resource rows stay with the caller.
  unlinkGroup(input: { orgId: string; groupId: string; projectIds: string[] }): Promise<void>;
};

export class OrgGroupMembershipService implements TOrgGroupMembershipService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly actorContextService: TActorContextService<TActorContextBase>,
    private readonly licenseService: TLicenseService,
    private readonly membershipService: TMembershipService,
    private readonly groupService: TGroupService
  ) {}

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

    const requested = await this.orgPermissionService.boundedRolePermissions(actor.org.id, roles);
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
      plan: await orgPlanFlags(this.licenseService, actor.org.id, roles),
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

    const requested = await this.orgPermissionService.boundedRolePermissions(actor.org.id, roles);
    const current = await this.groupService.findGroupMembership(orgScopeOf(actor), groupId);
    const held = await this.orgPermissionService.heldRolePermissions(
      actor.org.id,
      current ? Membership.boundedSlugsOf(current.roles) : []
    );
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
    const plan = await orgPlanFlags(this.licenseService, actor.org.id, roles);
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
    const held = await this.orgPermissionService.heldRolePermissions(
      actor.org.id,
      current ? Membership.boundedSlugsOf(current.roles) : []
    );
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

  within(tx: TTransaction): TOrgGroupMembershipTransaction {
    const memberships = this.membershipService.within(tx);
    return {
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
}

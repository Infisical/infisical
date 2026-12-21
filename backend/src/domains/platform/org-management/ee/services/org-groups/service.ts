import { OrgMembershipRole } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import {
  Group,
  Membership,
  TGroupManagementService,
  TGroupRecord,
  TGroupRoleInput,
  TOrgGroupRoleEntry
} from "@app/domains/platform/access-control/ce/module";
import { PlanFeature, ResourceLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionGroupActions,
  OrgPermissionSubjects,
  TOrgPermissionService,
  TOrgRolePermission
} from "@app/domains/platform/organizations/ce/module";

// A group as GET /groups/:id returns it: the group with its first org role.
export type TOrgGroupView = TGroupRecord & {
  role: string;
  // The membership role row's id, not the custom role's.
  roleId: string | null;
  customRoleSlug: string | null;
  customRole?: { id: string; name: string; slug: string; permissions: null; description: null };
};

export type TCreateOrgGroupInput = { actor: TActorContext; name: string; slug?: string; role: string };

export type TUpdateOrgGroupInput = {
  actor: TActorContext;
  groupId: string;
  name?: string;
  slug?: string;
  role?: string;
};

export type TOrgGroupService = {
  createGroup(input: TCreateOrgGroupInput): Promise<Group>;
  // For a root org group linked into a sub-org, only its role there can change.
  updateGroup(input: TUpdateOrgGroupInput): Promise<Group>;
  getGroup(input: { actor: TActorContext; groupId: string }): Promise<TOrgGroupView>;
  // One entry per org role of each group in the org.
  listGroups(input: { actor: TActorContext }): Promise<TOrgGroupRoleEntry[]>;
};

const groupRoleOf = (role: string, resolved: TOrgRolePermission): TGroupRoleInput => ({
  slug: role,
  customRoleId: resolved.role?.id ?? null
});

// Who may create and change groups, the privilege boundary and the plan. Access Control stores them.
export class OrgGroupService implements TOrgGroupService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly groupManagementService: TGroupManagementService
  ) {}

  async createGroup({ actor, name, slug, role }: TCreateOrgGroupInput): Promise<Group> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionGroupActions.Create, subject: OrgPermissionSubjects.Groups });

    (await this.licenseService.getPlan(actor.org.id)).assert(
      PlanFeature.Groups,
      "Failed to create group due to plan restriction. Upgrade plan to create group."
    );

    const [requested] = await this.orgPermissionService.getOrgPermissionByRoles({ orgId: actor.org.id, roles: [role] });
    if (role !== OrgMembershipRole.NoAccess) {
      permission.assertCanGrant({
        actions: OrgPermissionGroupActions.GrantPrivileges,
        subject: OrgPermissionSubjects.Groups,
        roles: [requested],
        message: "Failed to create group"
      });
    }

    const limits = await this.licenseService.getResourceLimits(actor.org.rootOrgId);
    return this.groupManagementService.createGroup({
      orgId: actor.org.id,
      name,
      slug,
      role: groupRoleOf(role, requested),
      countCap:
        limits.max(ResourceLimit.GroupsPerOrg) === null
          ? undefined
          : {
              rootOrgId: actor.org.rootOrgId,
              assertWithin: (used) =>
                limits.assertWithin({
                  limit: ResourceLimit.GroupsPerOrg,
                  used,
                  describe: (max) =>
                    `Your organization and its sub-organizations already have the maximum of ${max} groups. Delete groups you no longer use before creating another.`
                })
            }
    });
  }

  async updateGroup({ actor, groupId, name, slug, role }: TUpdateOrgGroupInput): Promise<Group> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionGroupActions.Edit, subject: OrgPermissionSubjects.Groups });

    (await this.licenseService.getPlan(actor.org.id)).assert(
      PlanFeature.Groups,
      "Failed to update group due to plan restriction Upgrade plan to update group."
    );

    const orgGroup = await this.groupManagementService.findOrgGroup({ orgId: actor.org.id, groupId });
    if (!orgGroup) throw new EntityNotFoundError({ message: `Failed to find group with ID ${groupId}` });
    const { group } = orgGroup;

    const isLinkedGroup = !group.isOwnedBy(actor.org.id);
    if (isLinkedGroup && (name || slug)) {
      throw new RuleViolationError({
        message: "Cannot update name or slug of a linked group. Only the role in this sub-organization can be updated."
      });
    }

    const held = await this.orgPermissionService.heldRolePermissions(
      actor.org.id,
      Membership.boundedSlugsOf(orgGroup.roles)
    );

    // IdP syncs match groups by name, so a rename can pull an IdP group's members into a more privileged group.
    // Bound it like adding a member.
    if (name && name !== group.name) {
      permission.assertOutranks({
        actions: OrgPermissionGroupActions.AddMembers,
        subject: OrgPermissionSubjects.Groups,
        held,
        message: "Failed to rename a more privileged group"
      });
    }

    let newRole: TGroupRoleInput | undefined;
    if (role) {
      const [requested] = await this.orgPermissionService.getOrgPermissionByRoles({
        orgId: actor.org.id,
        roles: [role]
      });
      permission.assertOutranks({
        actions: OrgPermissionGroupActions.GrantPrivileges,
        subject: OrgPermissionSubjects.Groups,
        held,
        message: "Failed to change the roles of a more privileged group"
      });
      permission.assertCanGrant({
        actions: OrgPermissionGroupActions.GrantPrivileges,
        subject: OrgPermissionSubjects.Groups,
        roles: [requested],
        message: "Failed to update group"
      });
      newRole = groupRoleOf(role, requested);
    }

    const rename = !isLinkedGroup && (name || slug) ? { name, slug } : undefined;
    if (!rename && !newRole) return group;
    return this.groupManagementService.updateGroup({ orgId: actor.org.id, groupId, rename, role: newRole });
  }

  async getGroup({ actor, groupId }: { actor: TActorContext; groupId: string }): Promise<TOrgGroupView> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionGroupActions.Read, subject: OrgPermissionSubjects.Groups });

    const orgGroup = await this.groupManagementService.findOrgGroup({ orgId: actor.org.id, groupId });
    if (!orgGroup) throw new EntityNotFoundError({ message: `Cannot find group with ID ${groupId}` });

    const [firstRole] = orgGroup.roles;
    return {
      ...orgGroup.group.toJSON(),
      role: firstRole?.role ?? "",
      roleId: firstRole?.id ?? null,
      customRoleSlug: firstRole?.customRoleSlug ?? null,
      customRole: firstRole?.customRoleSlug
        ? {
            id: firstRole.id,
            name: firstRole.customRoleName ?? "",
            slug: firstRole.customRoleSlug,
            permissions: null,
            description: null
          }
        : undefined
    };
  }

  async listGroups({ actor }: { actor: TActorContext }) {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionGroupActions.Read, subject: OrgPermissionSubjects.Groups });
    return this.groupManagementService.listOrgGroups(actor.org.id);
  }
}

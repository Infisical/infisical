import slugify from "@sindresorhus/slugify";

import { OrgMembershipRole, TGroups } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import {
  TemporaryAccess,
  TGroupManagementService,
  TGroupRoleInput,
  TOrgGroupRole
} from "@app/domains/platform/access-control/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgMemberRules,
  OrgPermissionGroupActions,
  OrgPermissionSubjects,
  TOrgPermissionService,
  TOrgRolePermission
} from "@app/domains/platform/organizations/ce/module";
import { alphaNumericNanoId } from "@app/lib/nanoid";

// A group as GET /groups/:id returns it: the group with its first org role.
export type TOrgGroupView = TGroups & {
  role: string;
  // The membership role row's id, as this endpoint has always returned it.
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
  createGroup(input: TCreateOrgGroupInput): Promise<TGroups>;
  // A root org's group linked into a sub-org can only have its role there changed.
  updateGroup(input: TUpdateOrgGroupInput): Promise<TGroups>;
  getGroup(input: { actor: TActorContext; groupId: string }): Promise<TOrgGroupView>;
  // One entry per org role of each group in the org.
  listGroups(input: { actor: TActorContext }): Promise<(TGroups & { role: string; roleId: string | null })[]>;
};

const toBoundsTargets = (rolePermissions: TOrgRolePermission[]) =>
  rolePermissions.map(({ permission, role }) => ({ permission, roleSlug: role?.slug }));

// The roles a group holds now, by slug, for comparing it against the actor's own permission.
const heldRoleSlugs = (roles: TOrgGroupRole[]) => [
  ...new Set(
    OrgMemberRules.rolesNeedingBounds(
      roles
        .filter((role) => TemporaryAccess.restore(role).isActive())
        .map((role) => ({ role: role.customRoleSlug || role.role }))
    ).map((role) => role.role)
  )
];

const groupRoleOf = (role: string, resolved: TOrgRolePermission): TGroupRoleInput => ({
  slug: role,
  customRoleId: resolved.role?.id ?? null
});

// An org's groups: who may create and change them, the privilege boundary, and the plan. Access Control stores them.
export class OrgGroupService implements TOrgGroupService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly groupManagementService: TGroupManagementService
  ) {}

  async createGroup({ actor, name, slug, role }: TCreateOrgGroupInput): Promise<TGroups> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionGroupActions.Create, subject: OrgPermissionSubjects.Groups });

    await this.assertPlanAllowsGroups(
      actor,
      "Failed to create group due to plan restriction. Upgrade plan to create group."
    );

    const [requested] = await this.orgPermissionService.getOrgPermissionByRoles({ orgId: actor.org.id, roles: [role] });
    if (role !== OrgMembershipRole.NoAccess) {
      permission.assertBounds({
        actions: OrgPermissionGroupActions.GrantPrivileges,
        subject: OrgPermissionSubjects.Groups,
        targets: [{ permission: requested.permission }],
        message: "Failed to create group"
      });
    }

    return this.groupManagementService.createGroup({
      orgId: actor.org.id,
      name,
      slug: slug || slugify(`${name}-${alphaNumericNanoId(4)}`),
      role: groupRoleOf(role, requested)
    });
  }

  async updateGroup({ actor, groupId, name, slug, role }: TUpdateOrgGroupInput): Promise<TGroups> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionGroupActions.Edit, subject: OrgPermissionSubjects.Groups });

    await this.assertPlanAllowsGroups(
      actor,
      "Failed to update group due to plan restriction Upgrade plan to update group."
    );

    const orgGroup = await this.groupManagementService.findOrgGroup({ orgId: actor.org.id, groupId });
    if (!orgGroup) throw new EntityNotFoundError({ message: `Failed to find group with ID ${groupId}` });
    const { group } = orgGroup;

    const isLinkedGroup = group.orgId !== actor.org.id;
    if (isLinkedGroup && (name || slug)) {
      throw new RuleViolationError({
        message: "Cannot update name or slug of a linked group. Only the role in this sub-organization can be updated."
      });
    }

    const held = await this.orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: heldRoleSlugs(orgGroup.roles),
      ignoreUnresolvedRoles: true
    });

    // IdP group syncs match groups by name, so a rename can pull an IdP group's members into this group, which can be
    // more privileged. Bound it like adding a member.
    if (name && name !== group.name) {
      permission.assertBounds({
        actions: OrgPermissionGroupActions.AddMembers,
        subject: OrgPermissionSubjects.Groups,
        targets: toBoundsTargets(held),
        message: "Failed to rename a more privileged group"
      });
    }

    let newRole: TGroupRoleInput | undefined;
    if (role) {
      const [requested] = await this.orgPermissionService.getOrgPermissionByRoles({
        orgId: actor.org.id,
        roles: [role]
      });
      permission.assertBounds({
        actions: OrgPermissionGroupActions.GrantPrivileges,
        subject: OrgPermissionSubjects.Groups,
        targets: toBoundsTargets(held),
        message: "Failed to change the roles of a more privileged group"
      });
      permission.assertBounds({
        actions: OrgPermissionGroupActions.GrantPrivileges,
        subject: OrgPermissionSubjects.Groups,
        targets: [{ permission: requested.permission }],
        message: "Failed to update group"
      });
      newRole = groupRoleOf(role, requested);
    }

    const rename = !isLinkedGroup && (name || slug) ? { name, slug: slug ? slugify(slug) : undefined } : undefined;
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
      ...orgGroup.group,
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

  private async assertPlanAllowsGroups(actor: TActorContext, refusal: string) {
    const plan = await this.licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.Groups)) throw new RuleViolationError({ message: refusal });
  }
}

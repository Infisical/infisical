import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { Role, TRoleChanges, TRoleService } from "@app/domains/platform/access-control/ce/module";
import { PlanFeature, ResourceLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgLevel,
  OrgPermissionActions,
  OrgPermissionSubjects,
  OrgRoles,
  TBuiltInOrgRole,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { UnpackedPermissionSchema } from "@app/lib/casl/permission-schemas";

import { TExternalGroupRoleMappings } from "../dependencies";

export type TOrgRoleView = {
  id: string;
  name: string;
  slug: string;
  description?: string | null;
  orgId: string;
  permissions: ReturnType<Role["unpackedRules"]>;
  createdAt: Date;
  updatedAt: Date;
};

export type TOrgPermissionsView = {
  permissions: unknown[];
  memberships: { id: string; actorUserId: string | null; actorGroupId: string | null; roles: { role: string }[] }[];
};

// Unpacked, as the API takes it.
export type TOrgRoleRule = { subject?: unknown; action?: unknown; conditions?: unknown; inverted?: boolean };

export type TCreateOrgRoleInput = {
  actor: TActorContext;
  slug: string;
  name: string;
  description?: string | null;
  rules: TOrgRoleRule[];
};

export type TUpdateOrgRoleInput = {
  actor: TActorContext;
  roleId: string;
  changes: Omit<TRoleChanges, "rules"> & { rules?: TOrgRoleRule[] };
};

export type TOrgRoleService = {
  createRole(input: TCreateOrgRoleInput): Promise<TOrgRoleView>;
  updateRole(input: TUpdateOrgRoleInput): Promise<TOrgRoleView>;
  // Returns the role as it was.
  deleteRole(input: { actor: TActorContext; roleId: string }): Promise<TOrgRoleView>;
  // Built-in roles first, then the org's custom roles by slug.
  listRoles(input: { actor: TActorContext }): Promise<TOrgRoleView[]>;
  getRoleById(input: { actor: TActorContext; roleId: string }): Promise<TOrgRoleView>;
  getRoleBySlug(input: { actor: TActorContext; slug: string }): Promise<TOrgRoleView>;
  getPermissions(input: { actor: TActorContext }): Promise<TOrgPermissionsView>;
};

const customView = (role: Role): TOrgRoleView => {
  const { id, name, slug, description, orgId, createdAt, updatedAt } = role.toJSON();
  return {
    id,
    name,
    slug,
    description,
    orgId: orgId as string,
    permissions: role.unpackedRules(),
    createdAt,
    updatedAt
  };
};

const builtInView = (role: TBuiltInOrgRole): TOrgRoleView => ({
  ...role,
  permissions: UnpackedPermissionSchema.array().parse(role.permissions)
});

const isSubOrg = (actor: TActorContext) => OrgLevel.of(actor.org).isSubOrg();

// Who may manage custom roles, what the plan allows, and what a sub-org's roles may grant. Access Control stores them.
export class OrgRoleService implements TOrgRoleService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly roleService: TRoleService,
    private readonly externalGroupRoleMappings: TExternalGroupRoleMappings
  ) {}

  async createRole({ actor, slug, name, description, rules }: TCreateOrgRoleInput): Promise<TOrgRoleView> {
    if (isSubOrg(actor)) OrgRoles.assertAllowedInSubOrg(rules);
    await this.assertAllowed(actor, OrgPermissionActions.Create);
    (await this.licenseService.getPlan(actor.org.id)).assert(
      PlanFeature.Rbac,
      "Failed to create custom role due to plan RBAC restriction. Upgrade to Infisical Enterprise plan to create custom roles."
    );
    const limits = await this.licenseService.getResourceLimits(actor.org.rootOrgId);
    const role = await this.roleService.createRole({
      owner: { orgId: actor.org.id },
      name,
      slug,
      description,
      rules,
      countCap:
        limits.max(ResourceLimit.OrgRolesPerOrg) === null
          ? undefined
          : {
              counting: { rootOrgId: actor.org.rootOrgId },
              assertWithin: (used) =>
                limits.assertWithin({
                  limit: ResourceLimit.OrgRolesPerOrg,
                  used,
                  describe: (max) =>
                    `Your organization and its sub-organizations already have the maximum of ${max} custom organization roles. Delete roles you no longer use before creating another.`
                })
            }
    });
    return customView(role);
  }

  async updateRole({ actor, roleId, changes }: TUpdateOrgRoleInput): Promise<TOrgRoleView> {
    if (isSubOrg(actor) && changes.rules) OrgRoles.assertAllowedInSubOrg(changes.rules);
    await this.assertAllowed(actor, OrgPermissionActions.Edit);
    (await this.licenseService.getPlan(actor.org.id)).assert(
      PlanFeature.Rbac,
      "Failed to update custom role due to plan RBAC restriction. Upgrade to Infisical Enterprise plan to update custom roles."
    );
    const role = await this.roleService.updateRole({ owner: { orgId: actor.org.id }, roleId, changes });
    return customView(role);
  }

  async deleteRole({ actor, roleId }: { actor: TActorContext; roleId: string }): Promise<TOrgRoleView> {
    await this.assertAllowed(actor, OrgPermissionActions.Delete);
    if (await this.externalGroupRoleMappings.isRoleMapped({ orgId: actor.org.id, roleId })) {
      throw new RuleViolationError({
        message:
          "Cannot delete role assigned to external group organization role mapping. Please re-assign external mapping and try again."
      });
    }
    const role = await this.roleService.deleteRole({ owner: { orgId: actor.org.id }, roleId });
    return customView(role);
  }

  async listRoles({ actor }: { actor: TActorContext }): Promise<TOrgRoleView[]> {
    await this.assertAllowed(actor, OrgPermissionActions.Read);
    const custom = await this.roleService.listRoles({ orgId: actor.org.id });
    return [...OrgRoles.builtInRoles(actor.org.id).map(builtInView), ...custom.map(customView)];
  }

  async getRoleById({ actor, roleId }: { actor: TActorContext; roleId: string }): Promise<TOrgRoleView> {
    await this.assertAllowed(actor, OrgPermissionActions.Read);
    const builtIn = OrgRoles.builtInRoles(actor.org.id).find((role) => role.id === roleId);
    if (builtIn) return builtInView(builtIn);
    const role = await this.roleService.findRoleById({ orgId: actor.org.id }, roleId);
    if (!role) throw new EntityNotFoundError({ message: `Role with id ${roleId} not found` });
    return customView(role);
  }

  async getRoleBySlug({ actor, slug }: { actor: TActorContext; slug: string }): Promise<TOrgRoleView> {
    await this.assertAllowed(actor, OrgPermissionActions.Read);
    const builtIn =
      OrgRoles.isBuiltInRole(slug) && OrgRoles.builtInRoles(actor.org.id).find((role) => role.slug === slug);
    if (builtIn) return builtInView(builtIn);
    const role = await this.roleService.findRoleBySlug({ orgId: actor.org.id }, slug);
    if (!role) throw new EntityNotFoundError({ message: `Role with slug ${slug} not found` });
    return customView(role);
  }

  async getPermissions({ actor }: { actor: TActorContext }): Promise<TOrgPermissionsView> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    return {
      permissions: permission.pack(),
      memberships: permission.memberships.map((membership) => membership.toPermissionsView())
    };
  }

  private async assertAllowed(actor: TActorContext, action: OrgPermissionActions) {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action, subject: OrgPermissionSubjects.Role });
  }
}

import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { Role, TRoleChanges, TRoleService } from "@app/domains/platform/access-control/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { UnpackedPermissionSchema } from "@app/lib/casl/permission-schemas";

import { OrgRoles, TBuiltInOrgRole } from "../../models/org-roles";
import { OrgPermissionActions, OrgPermissionSubjects } from "../../models/permissions/org-permission-set";
import { TExternalGroupRoleMappingStore } from "../dependencies";
import { TOrgPermissionService } from "../org-permission/service";

// A role as the org role endpoints return it, built-in or custom, with its rules unpacked.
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

// The actor's own org permission, packed, and the org memberships it comes from.
export type TOrgPermissionsView = {
  permissions: unknown[];
  memberships: { id: string; actorUserId: string | null; actorGroupId: string | null; roles: { role: string }[] }[];
};

// A rule as the API takes it, unpacked.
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

const isSubOrg = (actor: TActorContext) => actor.org.id !== actor.org.rootOrgId;

// An org's custom roles: who may manage them, what the plan allows, and what a sub-org's roles may grant. Access
// Control stores them.
export class OrgRoleService implements TOrgRoleService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly roleService: TRoleService,
    private readonly externalGroupRoleMappingStore: TExternalGroupRoleMappingStore
  ) {}

  async createRole({ actor, slug, name, description, rules }: TCreateOrgRoleInput): Promise<TOrgRoleView> {
    if (isSubOrg(actor)) OrgRoles.assertAllowedInSubOrg(rules);
    await this.assertAllowed(actor, OrgPermissionActions.Create);
    await this.assertPlanAllowsCustomRoles(
      actor,
      "Failed to create custom role due to plan RBAC restriction. Upgrade to Infisical Enterprise plan to create custom roles."
    );
    const role = await this.roleService.createRole({ owner: { orgId: actor.org.id }, name, slug, description, rules });
    return customView(role);
  }

  async updateRole({ actor, roleId, changes }: TUpdateOrgRoleInput): Promise<TOrgRoleView> {
    if (isSubOrg(actor) && changes.rules) OrgRoles.assertAllowedInSubOrg(changes.rules);
    await this.assertAllowed(actor, OrgPermissionActions.Edit);
    await this.assertPlanAllowsCustomRoles(
      actor,
      "Failed to update custom role due to plan RBAC restriction. Upgrade to Infisical Enterprise plan to update custom roles."
    );
    const role = await this.roleService.updateRole({ owner: { orgId: actor.org.id }, roleId, changes });
    return customView(role);
  }

  async deleteRole({ actor, roleId }: { actor: TActorContext; roleId: string }): Promise<TOrgRoleView> {
    await this.assertAllowed(actor, OrgPermissionActions.Delete);
    if (await this.externalGroupRoleMappingStore.isRoleMapped({ orgId: actor.org.id, roleId })) {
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
    if (OrgRoles.isReservedSlug(slug)) {
      const builtIn = OrgRoles.builtInRoles(actor.org.id).find((role) => role.slug === slug);
      if (!builtIn) throw new RuleViolationError({ message: `Role with slug ${slug} not found` });
      return builtInView(builtIn);
    }
    const role = await this.roleService.findRoleBySlug({ orgId: actor.org.id }, slug);
    if (!role) throw new EntityNotFoundError({ message: `Role with slug ${slug} not found` });
    return customView(role);
  }

  async getPermissions({ actor }: { actor: TActorContext }): Promise<TOrgPermissionsView> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    return {
      permissions: permission.pack(),
      // Expired temporary roles are left out.
      memberships: permission.memberships.map((membership) => ({
        id: membership.id,
        actorUserId: membership.actor.type === ActorType.USER ? membership.actor.id : null,
        actorGroupId: membership.viaGroupId,
        roles: membership.activeRoles().map((role) => ({ role: role.role }))
      }))
    };
  }

  private async assertAllowed(actor: TActorContext, action: OrgPermissionActions) {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action, subject: OrgPermissionSubjects.Role });
  }

  private async assertPlanAllowsCustomRoles(actor: TActorContext, refusal: string) {
    const plan = await this.licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.Rbac)) throw new RuleViolationError({ message: refusal });
  }
}

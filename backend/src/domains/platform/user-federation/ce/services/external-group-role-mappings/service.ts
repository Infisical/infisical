import { OrganizationActionScope, OrgMembershipRole, TExternalGroupOrgRoleMappings } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TRoleService } from "@app/domains/platform/access-control/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionMemberActions,
  OrgPermissionSubjects,
  OrgRoles,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { ExternalGroupRoleMappings } from "../../models/external-group-role-mappings";
import { TExternalGroupRoleMappingStore, TUserFederationStores } from "../dependencies";

export type TExternalGroupRoleMappingRequest = { groupName: string; roleSlug: string };

export type TExternalGroupRoleMappingsService = {
  list(actor: TActorContext): Promise<TExternalGroupOrgRoleMappings[]>;
  // Replaces the org's whole set. Returns the mappings it updated or inserted.
  replace(input: {
    actor: TActorContext;
    mappings: TExternalGroupRoleMappingRequest[];
  }): Promise<TExternalGroupOrgRoleMappings[]>;
  // For Org Management's role delete, which has already checked the actor. Read from the primary so a mapping saved
  // just before the delete still blocks it.
  isRoleMapped(input: { orgId: string; roleId: string }): Promise<boolean>;
};

export class ExternalGroupRoleMappingsService implements TExternalGroupRoleMappingsService {
  constructor(
    private readonly externalGroupRoleMappingStore: TExternalGroupRoleMappingStore,
    private readonly transactionRunner: TTransactionRunner<TUserFederationStores>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly roleService: TRoleService
  ) {}

  async list(actor: TActorContext): Promise<TExternalGroupOrgRoleMappings[]> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.Scim });

    const mappings = await this.externalGroupRoleMappingStore.findByOrgId(actor.org.id, { readFrom: ReadFrom.Replica });
    return mappings.toJSON().mappings;
  }

  async isRoleMapped({ orgId, roleId }: { orgId: string; roleId: string }): Promise<boolean> {
    const mappings = await this.externalGroupRoleMappingStore.findByOrgId(orgId, { readFrom: ReadFrom.Primary });
    return mappings.toJSON().mappings.some((mapping) => mapping.roleId === roleId);
  }

  async replace({
    actor,
    mappings: requested
  }: {
    actor: TActorContext;
    mappings: TExternalGroupRoleMappingRequest[];
  }): Promise<TExternalGroupOrgRoleMappings[]> {
    const orgId = actor.org.id;
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionActions.Edit, subject: OrgPermissionSubjects.Scim });

    // Checked on the request as given, before any role lookup, so a duplicate is reported ahead of a missing role.
    ExternalGroupRoleMappings.create({
      orgId,
      mappings: requested.map(({ groupName, roleSlug }) => ({ groupName, role: roleSlug, roleId: null }))
    });

    const plan = await this.licenseService.getPlan(orgId);
    const requestsCustomRole = requested.some(({ roleSlug }) => !OrgRoles.isBuiltInRole(roleSlug));
    if (requestsCustomRole && !plan.has(PlanFeature.Rbac)) {
      throw new RuleViolationError({
        message:
          "Failed to set group organization role mapping due to plan RBAC restriction. Upgrade plan to set custom role mapping."
      });
    }

    const current = await this.externalGroupRoleMappingStore.findByOrgId(orgId, { readFrom: ReadFrom.Primary });
    const needsCustomRoles =
      requestsCustomRole || current.mappings.some(({ role }) => role === OrgMembershipRole.Custom);
    const customRoles = needsCustomRoles ? await this.roleService.listRoles({ orgId }) : [];
    const customRoleBySlug = new Map(customRoles.map((role) => [role.slug, role]));
    const customRoleSlugById = new Map(customRoles.map((role) => [role.id, role.slug]));

    const next = ExternalGroupRoleMappings.create({
      orgId,
      mappings: requested.map(({ groupName, roleSlug }) => {
        if (OrgRoles.isBuiltInRole(roleSlug)) return { groupName, role: roleSlug, roleId: null };
        const customRole = customRoleBySlug.get(roleSlug);
        if (!customRole) throw new EntityNotFoundError({ message: `Custom role ${roleSlug} not found.` });
        return { groupName, role: OrgMembershipRole.Custom, roleId: customRole.id };
      })
    });

    const { granted, replaced } = current.changesTo(next);
    const slugOf = new Map(requested.map(({ groupName, roleSlug }) => [groupName, roleSlug]));
    const boundaryChecks = [
      ...replaced.flatMap((mapping) => {
        // A mapping whose custom role no longer resolves grants nothing, so there is no boundary to hold.
        const roleSlug =
          mapping.role === OrgMembershipRole.Custom
            ? mapping.roleId && customRoleSlugById.get(mapping.roleId)
            : mapping.role;
        return roleSlug
          ? [
              {
                roleSlug,
                message: `Failed to change the role mapping for group '${mapping.groupName}', which maps to role '${roleSlug}'`
              }
            ]
          : [];
      }),
      ...granted.flatMap(({ groupName }) => {
        const roleSlug = slugOf.get(groupName) as string;
        return roleSlug === OrgMembershipRole.NoAccess
          ? []
          : [{ roleSlug, message: `Failed to map group '${groupName}' to role '${roleSlug}'` }];
      })
    ];

    if (boundaryChecks.length) {
      const roleSlugs = [...new Set(boundaryChecks.map(({ roleSlug }) => roleSlug))];
      const rolePermissions = await this.orgPermissionService.getOrgPermissionByRoles({ orgId, roles: roleSlugs });
      boundaryChecks.forEach(({ roleSlug, message }) => {
        const { permission: target, role } = rolePermissions[roleSlugs.indexOf(roleSlug)];
        permission.assertBounds({
          actions: OrgPermissionMemberActions.GrantPrivileges,
          subject: OrgPermissionSubjects.Member,
          targets: [{ permission: target, roleSlug: role?.slug }],
          message
        });
      });
    }

    const saved = await this.transactionRunner.run(async ({ stores }) => {
      await stores.externalGroupRoleMappingLocks.lockOrgMappings(orgId);
      const latest = await stores.externalGroupRoleMappingStore.findByOrgId(orgId, { readFrom: ReadFrom.Primary });
      latest.assertUnchangedSince(current.mappings);
      return stores.externalGroupRoleMappingStore.replace({ current: latest, next });
    });
    return saved.toJSON().mappings;
  }
}

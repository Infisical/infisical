import { AccessScope, ProjectType, ResourceMembershipRole, ResourceType } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import type { TReadOptions } from "@app/domains/lib/data-access";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { TActorGrantsService } from "@app/domains/platform/access-control/ce/module";
import { ProjectResourcePermission, TProjectResourcePermissionService } from "@app/domains/platform/projects/ce/module";

import {
  PKI_RESOURCE_PERMISSION_SUB,
  PkiResourcePermissionActions,
  PkiResourcePermissionSet,
  PkiResourceRoles,
  TPkiManagedResourceType
} from "../../models/pki-resource-roles";

export type TGetPkiResourcePermissionInput = {
  actor: TActorContext;
  projectId: string;
  resourceType: TPkiManagedResourceType;
  resourceId: string;
};

export type TGetEditableResourceIdsInput = {
  actor: TActorContext;
  projectId: string;
  resourceType: TPkiManagedResourceType;
};

export type TPkiResourcePermissionService = {
  getResourcePermission(
    input: TGetPkiResourcePermissionInput,
    options?: TReadOptions
  ): Promise<ProjectResourcePermission<PkiResourcePermissionSet>>;
  getEditableResourceIds(input: TGetEditableResourceIdsInput): Promise<Set<string>>;
  getMyResourceRoles(input: TGetEditableResourceIdsInput): Promise<{
    isProjectAdmin: boolean;
    rolesByResourceId: Record<string, "admin" | "operator">;
  }>;
  getCallerCapabilities(
    input: TGetPkiResourcePermissionInput,
    options?: TReadOptions
  ): Promise<{
    canRead: boolean;
    canEdit: boolean;
    canDelete: boolean;
    canRevoke: boolean;
    canManageDeleteProtection: boolean;
    canManageAccess: boolean;
    isProjectAdmin: boolean;
    isImplicitAdmin: boolean;
    role: "read" | "operator" | "admin";
  }>;
};

export class PkiResourcePermissionService implements TPkiResourcePermissionService {
  private readonly rolesByType: Record<TPkiManagedResourceType, PkiResourceRoles> = {
    [ResourceType.CertificateAuthority]: new PkiResourceRoles(ResourceType.CertificateAuthority),
    [ResourceType.CertificatePolicy]: new PkiResourceRoles(ResourceType.CertificatePolicy),
    [ResourceType.CertificateProfile]: new PkiResourceRoles(ResourceType.CertificateProfile)
  };

  constructor(
    private readonly projectResourcePermissionService: TProjectResourcePermissionService,
    private readonly actorGrantsService: TActorGrantsService
  ) {}

  async getResourcePermission(
    { actor, projectId, resourceType, resourceId }: TGetPkiResourcePermissionInput,
    options?: TReadOptions
  ): Promise<ProjectResourcePermission<PkiResourcePermissionSet>> {
    const permission = await this.projectResourcePermissionService.getResourcePermission<PkiResourcePermissionSet>(
      {
        actor,
        projectId,
        type: ProjectType.CertificateManager,
        resources: [{ resourceType, resourceId }],
        roles: this.rolesByType[resourceType]
      },
      options
    );
    if (!permission.project) {
      throw new PermissionDeniedError({ message: "You are not a member of Certificate Manager." });
    }
    return permission;
  }

  async getMyResourceRoles({ actor, projectId, resourceType }: TGetEditableResourceIdsInput): Promise<{
    isProjectAdmin: boolean;
    rolesByResourceId: Record<string, "admin" | "operator">;
  }> {
    const holder = Actor.fromPrincipal(actor.principal);
    const [memberships, projectMembership] = await Promise.all([
      this.actorGrantsService.listResourceMemberships({
        actor: holder,
        projectId,
        resourceTypes: [resourceType]
      }),
      this.actorGrantsService.getActorGrants({
        actor: holder,
        scope: { scope: AccessScope.Project, orgId: actor.org.id, projectId }
      })
    ]);

    const isProjectAdmin = projectMembership.active().some((g) => !g.isCustom() && g.builtInSlug() === "admin");
    const now = new Date();
    const rolesByResourceId: Record<string, "admin" | "operator"> = {};
    for (const membership of memberships) {
      if (!membership.isActive || !membership.resourceId) continue;
      for (const role of membership.activeRoles(now)) {
        if (role.customRoleId) continue;
        if (role.role === ResourceMembershipRole.Admin) {
          rolesByResourceId[membership.resourceId] = "admin";
        } else if (role.role === ResourceMembershipRole.Operator && !rolesByResourceId[membership.resourceId]) {
          rolesByResourceId[membership.resourceId] = "operator";
        }
      }
    }
    return { isProjectAdmin, rolesByResourceId };
  }

  async getEditableResourceIds(input: TGetEditableResourceIdsInput): Promise<Set<string>> {
    const { rolesByResourceId } = await this.getMyResourceRoles(input);
    return new Set(Object.keys(rolesByResourceId));
  }

  async getCallerCapabilities(input: TGetPkiResourcePermissionInput, options?: TReadOptions) {
    const permission = await this.getResourcePermission(input, options);
    const subject = PKI_RESOURCE_PERMISSION_SUB[input.resourceType];
    const canRead = permission.can({ action: PkiResourcePermissionActions.Read, subject });
    const canEdit = permission.can({ action: PkiResourcePermissionActions.Edit, subject });
    const canDelete = permission.can({ action: PkiResourcePermissionActions.Delete, subject });
    const canRevoke = permission.can({ action: PkiResourcePermissionActions.Revoke, subject });
    const canManageDeleteProtection = permission.can({
      action: PkiResourcePermissionActions.ManageDeleteProtection,
      subject
    });
    const canManageAccess = permission.can({ action: PkiResourcePermissionActions.ManageAccess, subject });
    let role: "read" | "operator" | "admin" = "read";
    if (permission.hasRole({ slug: ResourceMembershipRole.Admin })) {
      role = "admin";
    } else if (permission.hasRole({ slug: ResourceMembershipRole.Operator })) {
      role = "operator";
    }

    return {
      canRead,
      canEdit,
      canDelete,
      canRevoke,
      canManageDeleteProtection,
      canManageAccess,
      isProjectAdmin: permission.isProjectAdmin,
      isImplicitAdmin: permission.isImplicitAdmin,
      role
    };
  }
}

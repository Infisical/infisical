import { ProjectType, ResourceMembershipRole, ResourceType } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import type { TReadOptions } from "@app/domains/lib/data-access";
import { TActorGrantsService } from "@app/domains/platform/access-control/ce/module";
import {
  ProjectResourcePermission,
  TProjectResourcePermissionService
} from "@app/domains/platform/projects/ce/module";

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

  getResourcePermission(
    { actor, projectId, resourceType, resourceId }: TGetPkiResourcePermissionInput,
    options?: TReadOptions
  ): Promise<ProjectResourcePermission<PkiResourcePermissionSet>> {
    return this.projectResourcePermissionService.getResourcePermission<PkiResourcePermissionSet>(
      {
        actor,
        projectId,
        type: ProjectType.CertificateManager,
        resources: [{ resourceType, resourceId }],
        roles: this.rolesByType[resourceType]
      },
      options
    );
  }

  async getEditableResourceIds({
    actor,
    projectId,
    resourceType
  }: TGetEditableResourceIdsInput): Promise<Set<string>> {
    const holder = Actor.fromPrincipal(actor.principal);
    const memberships = await this.actorGrantsService.listResourceMemberships({
      actor: holder,
      projectId,
      resourceTypes: [resourceType]
    });
    const now = new Date();
    const editableIds = new Set<string>();
    for (const membership of memberships) {
      if (!membership.isActive || !membership.resourceId) continue;
      const hasEditableRole = membership
        .activeRoles(now)
        .some(
          (r) =>
            !r.customRoleId &&
            (r.role === ResourceMembershipRole.Operator || r.role === ResourceMembershipRole.Admin)
        );
      if (hasEditableRole) {
        editableIds.add(membership.resourceId);
      }
    }
    return editableIds;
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
    const role: "read" | "operator" | "admin" = permission.hasRole({ slug: ResourceMembershipRole.Admin })
      ? "admin"
      : permission.hasRole({ slug: ResourceMembershipRole.Operator })
        ? "operator"
        : "read";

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

import { AccessScope, ProjectMembershipRole, ProjectType, ResourceMembershipRole, ResourceType } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom, type TReadOptions } from "@app/domains/lib/data-access";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Membership, TActorGrantsService } from "@app/domains/platform/access-control/ce/module";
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

export type TPkiResourceCallerCapabilities = {
  canRead: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canManageAccess: boolean;
  isProjectAdmin: boolean;
  isImplicitAdmin: boolean;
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
  ): Promise<TPkiResourceCallerCapabilities>;
};

const NOT_A_PRODUCT_MEMBER = "You are not a member of Certificate Manager.";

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
        resources: [{ resourceType, resourceId: resourceId.toLowerCase() }],
        roles: this.rolesByType[resourceType]
      },
      options
    );
    if (!permission.project) {
      throw new PermissionDeniedError({ message: NOT_A_PRODUCT_MEMBER });
    }
    return permission;
  }

  async getMyResourceRoles({ actor, projectId, resourceType }: TGetEditableResourceIdsInput): Promise<{
    isProjectAdmin: boolean;
    rolesByResourceId: Record<string, "admin" | "operator">;
  }> {
    const holder = Actor.fromPrincipal(actor.principal);
    const readOptions = { readFrom: ReadFrom.Primary };
    const [memberships, projectMembership] = await Promise.all([
      this.actorGrantsService.listResourceMemberships(
        { actor: holder, projectId, resourceTypes: [resourceType] },
        readOptions
      ),
      this.actorGrantsService.getActorGrants(
        { actor: holder, scope: { scope: AccessScope.Project, orgId: actor.org.id, projectId } },
        readOptions
      )
    ]);
    if (!PkiResourcePermissionService.holdsLiveProductRole(projectMembership.memberships)) {
      throw new PermissionDeniedError({ message: NOT_A_PRODUCT_MEMBER });
    }

    const isProjectAdmin = projectMembership.hasActiveRole(ProjectMembershipRole.Admin);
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

  // Whether Product memberships let their holder act in Certificate Manager. ProjectResourcePermissionService refuses
  // a caller on the same rule (an expired or No Access role is not membership), and a grant target or a last-Admin
  // holder must pass it too, or the only Admin who can act could be demoted in favor of one who can't.
  static holdsLiveProductRole(productMemberships: readonly Membership[], now: Date = new Date()): boolean {
    return productMemberships.some(
      (membership) =>
        membership.isActive &&
        membership.activeRoles(now).some((role) => role.effectiveSlug !== ProjectMembershipRole.NoAccess)
    );
  }

  static capabilitiesFromPermission(
    resourceType: TPkiManagedResourceType,
    permission: ProjectResourcePermission<PkiResourcePermissionSet>
  ): TPkiResourceCallerCapabilities {
    const subject = PKI_RESOURCE_PERMISSION_SUB[resourceType];
    return {
      canRead: permission.can({ action: PkiResourcePermissionActions.Read, subject }),
      canEdit: permission.can({ action: PkiResourcePermissionActions.Edit, subject }),
      canDelete: permission.can({ action: PkiResourcePermissionActions.Delete, subject }),
      canManageAccess: permission.can({ action: PkiResourcePermissionActions.ManageAccess, subject }),
      isProjectAdmin: permission.isProjectAdmin,
      isImplicitAdmin: permission.isImplicitAdmin
    };
  }

  async getCallerCapabilities(input: TGetPkiResourcePermissionInput, options?: TReadOptions) {
    const permission = await this.getResourcePermission(input, options);
    return PkiResourcePermissionService.capabilitiesFromPermission(input.resourceType, permission);
  }
}

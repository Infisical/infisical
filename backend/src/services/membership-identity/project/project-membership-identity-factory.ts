import { AccessScope, getAdminMemberOnlyProductLabel, ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import {
  isCustomProjectRole,
  ProjectPermissionIdentityActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { AgentVaultMemberType } from "@app/ee/services/agent-vault/agent-vault-enums";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ForbiddenRequestError, InternalServerError } from "@app/lib/errors";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { TIdentityDALFactory } from "@app/services/identity/identity-dal";
import {
  assertAgentVaultAdminOnlyChange,
  assertAgentVaultRemovalBoundary,
  assertAgentVaultRoleLimits,
  checkedRoleSlugsOf,
  filterRolesNeedingPrivilegeBoundary,
  readTargetForAgentVaultRecheck,
  resolveMembershipRoleSlugs,
  rolesGiveAdmin,
  toBoundsTargets
} from "@app/services/membership/membership-fns";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";

import { TMembershipIdentityDALFactory } from "../membership-identity-dal";
import { TMembershipIdentityScopeFactory } from "../membership-identity-types";

type TProjectMembershipIdentityScopeFactoryDep = {
  projectPermissionService: TProjectPermissionService;
  secretsPermissionService: TSecretsPermissionService;
  identityDAL: Pick<TIdentityDALFactory, "findById">;
  orgDAL: Pick<TOrgDALFactory, "findActorsWithActiveOrgAccess">;
  membershipIdentityDAL: Pick<TMembershipIdentityDALFactory, "getIdentityById" | "transaction">;
  projectDAL: Pick<TProjectDALFactory, "findById">;
};

export const newProjectMembershipIdentityFactory = ({
  projectPermissionService,
  secretsPermissionService,
  orgDAL,
  identityDAL,
  projectDAL,
  membershipIdentityDAL
}: TProjectMembershipIdentityScopeFactoryDep): TMembershipIdentityScopeFactory => {
  const getScopeField: TMembershipIdentityScopeFactory["getScopeField"] = (dto) => {
    if (dto.scope === AccessScope.Project) {
      return { key: "projectId" as const, value: dto.projectId };
    }
    throw new InternalServerError({ message: "Invalid scope provided for the project factory" });
  };

  const getScopeDatabaseFields: TMembershipIdentityScopeFactory["getScopeDatabaseFields"] = (dto) => {
    if (dto.scope === AccessScope.Project) {
      return { scopeOrgId: dto.orgId, scopeProjectId: dto.projectId };
    }
    throw new InternalServerError({ message: "Invalid scope provided for the project factory" });
  };

  const isCustomRole: TMembershipIdentityScopeFactory["isCustomRole"] = (role) => isCustomProjectRole(role);

  // Same add rule as everywhere else (findActorsWithActiveOrgAccess). Reconcile revokes the row if the group
  // path goes.
  const assertOrgAccess = async (identityId: string, orgId: string) => {
    const withOrgAccess = await orgDAL.findActorsWithActiveOrgAccess({ orgId, userIds: [], identityIds: [identityId] });
    if (!withOrgAccess.identityIds.has(identityId)) {
      throw new BadRequestError({
        message: `Machine identity '${identityId}' is not an active member of this organization`
      });
    }
  };

  const onCreateMembershipIdentityGuard: TMembershipIdentityScopeFactory["onCreateMembershipIdentityGuard"] = async (
    dto
  ) => {
    const scope = getScopeField(dto.scopeData);
    const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
      actor: dto.actor,
      projectId: scope.value
    });
    permission.assert({ action: ProjectPermissionIdentityActions.Create, subject: ProjectPermissionSub.Identity });

    const project = await requestMemoize(requestMemoKeys.projectFindById(scope.value), () =>
      projectDAL.findById(scope.value)
    );
    const adminMemberOnlyLabel = getAdminMemberOnlyProductLabel(project?.type);
    if (adminMemberOnlyLabel) {
      const invalidRoles = dto.data.roles.filter(
        (r) => r.role !== ProjectMembershipRole.Admin && r.role !== ProjectMembershipRole.Member
      );
      if (invalidRoles.length > 0) {
        throw new BadRequestError({
          message: `${adminMemberOnlyLabel} only supports Admin and Member roles.`
        });
      }
      // One role per membership: the product routes write exactly one, and their member lists read one.
      if (dto.data.roles.length > 1) {
        throw new BadRequestError({
          message: `${adminMemberOnlyLabel} memberships hold a single role.`
        });
      }
    }

    assertAgentVaultRoleLimits({ project, roles: dto.data.roles });
    assertAgentVaultAdminOnlyChange({
      project,
      hasRole: (slug) => permission.hasRole({ slug }),
      givesAdmin: rolesGiveAdmin(dto.data.roles),
      touchesAdmin: false
    });

    await assertOrgAccess(dto.data.identityId, dto.actor.org.id);

    const identityDetails = await requestMemoize(requestMemoKeys.identityFindById(dto.data.identityId), () =>
      identityDAL.findById(dto.data.identityId)
    );
    if (identityDetails.projectId) {
      throw new BadRequestError({ message: "Failed to create project membership for a project scoped identity" });
    }

    const permissionRoles = await projectPermissionService.getProjectPermissionByRoles({
      projectId: scope.value,
      roles: filterRolesNeedingPrivilegeBoundary(dto.data.roles).map((el) => el.role)
    });
    for (const permissionRole of permissionRoles) {
      permission.assertBounds({
        actions: [ProjectPermissionIdentityActions.AssignRole, ProjectPermissionIdentityActions.GrantPrivileges],
        subject: ProjectPermissionSub.Identity,
        fields: {
          identityId: identityDetails.id,
          assignableRole: permissionRole.role?.slug
        },
        targets: [{ permission: permissionRole.permission }],
        message: "Failed to create identity project membership"
      });
    }
  };

  const onUpdateMembershipIdentityGuard: TMembershipIdentityScopeFactory["onUpdateMembershipIdentityGuard"] = async (
    dto
  ) => {
    const scope = getScopeField(dto.scopeData);
    const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
      actor: dto.actor,
      projectId: scope.value
    });
    permission.assert({
      action: ProjectPermissionIdentityActions.Edit,
      subject: ProjectPermissionSub.Identity,
      fields: { identityId: dto.selector.identityId }
    });

    const project = await requestMemoize(requestMemoKeys.projectFindById(scope.value), () =>
      projectDAL.findById(scope.value)
    );
    const isAgentVault = project?.type === ProjectType.AgentVault;
    // As on Agent Vault's own members routes: nobody changes their own roles there, an admin included.
    if (
      isAgentVault &&
      dto.actor.principal.type === ActorType.IDENTITY &&
      dto.selector.identityId === dto.actor.principal.id
    ) {
      throw new ForbiddenRequestError({ message: "You cannot change your own role" });
    }
    const adminMemberOnlyLabel = getAdminMemberOnlyProductLabel(project?.type);
    if (adminMemberOnlyLabel) {
      const invalidRoles = dto.data.roles.filter(
        (r) => r.role !== ProjectMembershipRole.Admin && r.role !== ProjectMembershipRole.Member
      );
      if (invalidRoles.length > 0) {
        throw new BadRequestError({
          message: `${adminMemberOnlyLabel} only supports Admin and Member roles.`
        });
      }
      // One role per membership: the product routes write exactly one, and their member lists read one.
      if (dto.data.roles.length > 1) {
        throw new BadRequestError({
          message: `${adminMemberOnlyLabel} memberships hold a single role.`
        });
      }
    }

    const identityDetails = await requestMemoize(requestMemoKeys.identityFindById(dto.selector.identityId), () =>
      identityDAL.findById(dto.selector.identityId)
    );
    if (identityDetails.projectId && identityDetails.projectId !== scope.value) {
      throw new BadRequestError({ message: "Failed to update project membership for a project scoped identity" });
    }
    if (!identityDetails.projectId) {
      await assertOrgAccess(dto.selector.identityId, dto.actor.org.id);
    }

    const targetMembership = await readTargetForAgentVaultRecheck(membershipIdentityDAL, isAgentVault, (tx) =>
      membershipIdentityDAL.getIdentityById({ scopeData: dto.scopeData, identityId: dto.selector.identityId, tx })
    );
    const targetRoles = targetMembership ? resolveMembershipRoleSlugs(targetMembership.roles) : [];
    assertAgentVaultRoleLimits({ project, roles: dto.data.roles });
    assertAgentVaultAdminOnlyChange({
      project,
      hasRole: (slug) => permission.hasRole({ slug }),
      givesAdmin: rolesGiveAdmin(dto.data.roles),
      touchesAdmin: targetRoles.includes(ProjectMembershipRole.Admin)
    });
    const targetPermissions = await projectPermissionService.getProjectPermissionByRoles({
      projectId: scope.value,
      roles: targetRoles,
      ignoreUnresolvedRoles: true
    });
    permission.assertBounds({
      actions: [ProjectPermissionIdentityActions.AssignRole, ProjectPermissionIdentityActions.GrantPrivileges],
      subject: ProjectPermissionSub.Identity,
      fields: { identityId: dto.selector.identityId },
      targets: toBoundsTargets(targetPermissions),
      message: "Failed to change the roles of a more privileged identity"
    });

    const permissionRoles = await projectPermissionService.getProjectPermissionByRoles({
      projectId: scope.value,
      roles: filterRolesNeedingPrivilegeBoundary(dto.data.roles).map((el) => el.role)
    });
    for (const permissionRole of permissionRoles) {
      permission.assertBounds({
        actions: [ProjectPermissionIdentityActions.AssignRole, ProjectPermissionIdentityActions.GrantPrivileges],
        subject: ProjectPermissionSub.Identity,
        fields: {
          identityId: identityDetails.id,
          assignableRole: permissionRole.role?.slug
        },
        targets: [{ permission: permissionRole.permission }],
        message: "Failed to update identity project membership"
      });
    }

    return isAgentVault ? { checkedRoleSlugs: checkedRoleSlugsOf(targetMembership?.roles ?? []) } : undefined;
  };

  const onDeleteMembershipIdentityGuard: TMembershipIdentityScopeFactory["onDeleteMembershipIdentityGuard"] = async (
    dto
  ) => {
    const scope = getScopeField(dto.scopeData);
    const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
      actor: dto.actor,
      projectId: scope.value
    });

    permission.assert({
      action: ProjectPermissionIdentityActions.Delete,
      subject: ProjectPermissionSub.Identity,
      fields: { identityId: dto.selector.identityId }
    });

    const identityDetails = await requestMemoize(requestMemoKeys.identityFindById(dto.selector.identityId), () =>
      identityDAL.findById(dto.selector.identityId)
    );
    if (identityDetails.projectId) {
      throw new BadRequestError({ message: "Failed to delete project membership for a project scoped identity" });
    }

    const project = await requestMemoize(requestMemoKeys.projectFindById(scope.value), () =>
      projectDAL.findById(scope.value)
    );
    const isAgentVault = project?.type === ProjectType.AgentVault;
    const targetMembership = await readTargetForAgentVaultRecheck(membershipIdentityDAL, isAgentVault, (tx) =>
      membershipIdentityDAL.getIdentityById({ scopeData: dto.scopeData, identityId: dto.selector.identityId, tx })
    );
    const targetRoles = targetMembership ? resolveMembershipRoleSlugs(targetMembership.roles) : [];
    assertAgentVaultAdminOnlyChange({
      project,
      hasRole: (slug) => permission.hasRole({ slug }),
      givesAdmin: false,
      touchesAdmin: targetRoles.includes(ProjectMembershipRole.Admin)
    });
    const targetPermissions = await projectPermissionService.getProjectPermissionByRoles({
      projectId: scope.value,
      roles: targetRoles,
      ignoreUnresolvedRoles: true
    });

    permission.assertBounds({
      actions: ProjectPermissionIdentityActions.Delete,
      subject: ProjectPermissionSub.Identity,
      fields: { identityId: dto.selector.identityId },
      targets: toBoundsTargets(targetPermissions),
      message: "Failed to remove a more privileged identity from the project"
    });
    assertAgentVaultRemovalBoundary({
      project,
      permission,
      memberType: AgentVaultMemberType.MachineIdentity,
      fields: { identityId: dto.selector.identityId },
      targets: toBoundsTargets(targetPermissions),
      message: "Failed to remove a more privileged identity from the project"
    });

    return isAgentVault ? { checkedRoleSlugs: checkedRoleSlugsOf(targetMembership?.roles ?? []) } : undefined;
  };

  const onListMembershipIdentityGuard: TMembershipIdentityScopeFactory["onListMembershipIdentityGuard"] = async (
    dto
  ) => {
    const scope = getScopeField(dto.scopeData);
    const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
      actor: dto.actor,
      projectId: scope.value
    });

    permission.assert({ action: ProjectPermissionIdentityActions.Read, subject: ProjectPermissionSub.Identity });

    return (arg) =>
      permission.can({
        action: ProjectPermissionIdentityActions.Read,
        subject: ProjectPermissionSub.Identity,
        fields: { identityId: arg.identityId }
      });
  };

  const onGetMembershipIdentityByIdentityIdGuard: TMembershipIdentityScopeFactory["onGetMembershipIdentityByIdentityIdGuard"] =
    async (dto) => {
      const scope = getScopeField(dto.scopeData);
      const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
        actor: dto.actor,
        projectId: scope.value
      });

      permission.assert({
        action: ProjectPermissionIdentityActions.Read,
        subject: ProjectPermissionSub.Identity,
        fields: { identityId: dto.selector.identityId }
      });
    };

  return {
    onCreateMembershipIdentityGuard,
    onUpdateMembershipIdentityGuard,
    onDeleteMembershipIdentityGuard,
    onListMembershipIdentityGuard,
    onGetMembershipIdentityByIdentityIdGuard,
    getScopeField,
    getScopeDatabaseFields,
    isCustomRole
  };
};

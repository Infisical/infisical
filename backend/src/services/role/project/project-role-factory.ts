import { AccessScope, ProjectType } from "@app/db/schemas";
import { Grant } from "@app/domains/platform/access-control/ce/module";
import {
  isCustomProjectRole,
  ProjectPermissionActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { BadRequestError } from "@app/lib/errors";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { getPredefinedRoles as buildPredefinedRoles } from "@app/services/project-role/project-role-fns";
import { TProjectDALFactory } from "@app/services/project/project-dal";

import { TRoleScopeFactory } from "../role-types";

type TProjectRoleScopeFactoryDep = {
  projectPermissionService: TProjectPermissionService;
  projectDAL: Pick<TProjectDALFactory, "findById">;
};

export const newProjectRoleFactory = ({
  projectPermissionService,
  projectDAL
}: TProjectRoleScopeFactoryDep): TRoleScopeFactory => {
  const getScopeField: TRoleScopeFactory["getScopeField"] = (dto) => {
    if (dto.scope === AccessScope.Project) {
      return { key: "projectId" as const, value: dto.projectId };
    }
    throw new BadRequestError({ message: "Invalid scope provided for the factory" });
  };

  const isCustomRole: TRoleScopeFactory["isCustomRole"] = (role: string) => isCustomProjectRole(role);

  const onCreateRoleGuard: TRoleScopeFactory["onCreateRoleGuard"] = async (dto) => {
    const scope = getScopeField(dto.scopeData);
    const permission = await projectPermissionService.getProjectPermission({
      actor: dto.actor,
      projectId: scope.value
    });
    permission.assert({ action: ProjectPermissionActions.Create, subject: ProjectPermissionSub.Role });
  };

  const onUpdateRoleGuard: TRoleScopeFactory["onUpdateRoleGuard"] = async (dto) => {
    const scope = getScopeField(dto.scopeData);
    const permission = await projectPermissionService.getProjectPermission({
      actor: dto.actor,
      projectId: scope.value
    });
    permission.assert({ action: ProjectPermissionActions.Edit, subject: ProjectPermissionSub.Role });
  };

  const onDeleteRoleGuard: TRoleScopeFactory["onDeleteRoleGuard"] = async (dto) => {
    const scope = getScopeField(dto.scopeData);
    const permission = await projectPermissionService.getProjectPermission({
      actor: dto.actor,
      projectId: scope.value
    });
    permission.assert({ action: ProjectPermissionActions.Delete, subject: ProjectPermissionSub.Role });
  };

  const onListRoleGuard: TRoleScopeFactory["onListRoleGuard"] = async (dto) => {
    const scope = getScopeField(dto.scopeData);
    const permission = await projectPermissionService.getProjectPermission({
      actor: dto.actor,
      projectId: scope.value
    });
    permission.assert({ action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.Role });
  };

  const onGetRoleByIdGuard: TRoleScopeFactory["onGetRoleByIdGuard"] = async (dto) => {
    const scope = getScopeField(dto.scopeData);
    const permission = await projectPermissionService.getProjectPermission({
      actor: dto.actor,
      projectId: scope.value
    });
    permission.assert({ action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.Role });
  };

  const onGetRoleBySlugGuard: TRoleScopeFactory["onGetRoleBySlugGuard"] = async (dto) => {
    const scope = getScopeField(dto.scopeData);
    const permission = await projectPermissionService.getProjectPermission({
      actor: dto.actor,
      projectId: scope.value
    });
    permission.assert({ action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.Role });
  };

  const getPredefinedRoles: TRoleScopeFactory["getPredefinedRoles"] = async (scopeData) => {
    const scope = getScopeField(scopeData);
    const project = await requestMemoize(requestMemoKeys.projectFindById(scope.value), () =>
      projectDAL.findById(scope.value)
    );
    if (!project) throw new BadRequestError({ message: "Project not found" });
    const projectType = project.type as ProjectType;
    const roles = buildPredefinedRoles({ projectId: project.id, projectType });
    if (projectType !== ProjectType.AgentVault) return roles;
    // Agent Vault's built-in roles grant its own rules, so the roles list shows those, and a copy of Admin copies them.
    const projectRoles = projectPermissionService.getProjectRoles({ projectType });
    return roles.map((role) => ({ ...role, permissions: projectRoles.rulesFor(Grant.restore({ slug: role.slug })) }));
  };

  return {
    onCreateRoleGuard,
    onUpdateRoleGuard,
    onDeleteRoleGuard,
    onListRoleGuard,
    onGetRoleByIdGuard,
    onGetRoleBySlugGuard,
    getScopeField,
    getPredefinedRoles,
    isCustomRole
  };
};

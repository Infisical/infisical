import { AccessScope, AccessScopeData } from "@app/db/schemas";
import { ProjectPermissionGroupActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { InternalServerError } from "@app/lib/errors";

import { TMembershipGroupScopeReadFactory } from "../membership-group-types";

type TProjectMembershipGroupScopeFactoryDep = {
  secretsPermissionService: TSecretsPermissionService;
};

export const newProjectMembershipGroupFactory = ({
  secretsPermissionService
}: TProjectMembershipGroupScopeFactoryDep): TMembershipGroupScopeReadFactory => {
  const projectIdOf = (scopeData: AccessScopeData) => {
    if (scopeData.scope === AccessScope.Project) return scopeData.projectId;
    throw new InternalServerError({ message: "Invalid scope provided for the project factory" });
  };

  const getScopeDatabaseFields: TMembershipGroupScopeReadFactory["getScopeDatabaseFields"] = (dto) => {
    if (dto.scope === AccessScope.Project) {
      return { scopeOrgId: dto.orgId, scopeProjectId: dto.projectId };
    }
    throw new InternalServerError({ message: "Invalid scope provided for the project factory" });
  };

  const onListMembershipGroupGuard: TMembershipGroupScopeReadFactory["onListMembershipGroupGuard"] = async (dto) => {
    const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
      actor: dto.actor,
      projectId: projectIdOf(dto.scopeData)
    });

    permission.assert({ action: ProjectPermissionGroupActions.Read, subject: ProjectPermissionSub.Groups });
  };

  const onGetMembershipGroupByGroupIdGuard: TMembershipGroupScopeReadFactory["onGetMembershipGroupByGroupIdGuard"] =
    async (dto) => {
      const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
        actor: dto.actor,
        projectId: projectIdOf(dto.scopeData)
      });

      permission.assert({ action: ProjectPermissionGroupActions.Read, subject: ProjectPermissionSub.Groups });
    };

  return {
    onListMembershipGroupGuard,
    onGetMembershipGroupByGroupIdGuard,
    getScopeDatabaseFields
  };
};

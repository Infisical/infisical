import { AccessScope, AccessScopeData } from "@app/db/schemas";
import { ProjectPermissionIdentityActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { InternalServerError } from "@app/lib/errors";

import { TMembershipIdentityScopeFactory } from "../membership-identity-types";

type TProjectMembershipIdentityScopeFactoryDep = {
  secretsPermissionService: TSecretsPermissionService;
};

export const newProjectMembershipIdentityFactory = ({
  secretsPermissionService
}: TProjectMembershipIdentityScopeFactoryDep): TMembershipIdentityScopeFactory => {
  const projectIdOf = (scopeData: AccessScopeData) => {
    if (scopeData.scope === AccessScope.Project) return scopeData.projectId;
    throw new InternalServerError({ message: "Invalid scope provided for the project factory" });
  };

  const onListMembershipIdentityGuard: TMembershipIdentityScopeFactory["onListMembershipIdentityGuard"] = async (
    dto
  ) => {
    const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
      actor: dto.actor,
      projectId: projectIdOf(dto.scopeData)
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
      const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
        actor: dto.actor,
        projectId: projectIdOf(dto.scopeData)
      });

      permission.assert({
        action: ProjectPermissionIdentityActions.Read,
        subject: ProjectPermissionSub.Identity,
        fields: { identityId: dto.selector.identityId }
      });
    };

  return {
    onListMembershipIdentityGuard,
    onGetMembershipIdentityByIdentityIdGuard
  };
};

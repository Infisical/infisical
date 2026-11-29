import { requestContext } from "@fastify/request-context";

import { AccessScope } from "@app/db/schemas";
import { Membership } from "@app/domains/platform/access-control/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { RequestContextKey } from "@app/lib/request-context/request-context-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";

import { TIdentityDALFactory } from "../identity/identity-dal";
import { TUserDALFactory } from "../user/user-dal";
import { TGetUserPermissionDTO } from "./role-types";

// Expired temporary roles are left out.
const membershipRows = (memberships: Membership[]) =>
  memberships.map((membership) => ({
    id: membership.id,
    actorUserId: membership.actor.type === ActorType.USER ? membership.actor.id : null,
    actorGroupId: membership.viaGroupId,
    roles: membership.activeRoles().map((role) => ({ role: role.role }))
  }));

type TRoleServiceFactoryDep = {
  identityDAL: Pick<TIdentityDALFactory, "findById">;
  userDAL: Pick<TUserDALFactory, "findById">;
  secretsPermissionService: Pick<TSecretsPermissionService, "getProjectPermissionWithFolderGrants">;
};

export type TRoleServiceFactory = ReturnType<typeof roleServiceFactory>;

// The actor's own project permission. Project roles are served by Projects (ProjectRoleService), org roles by
// Organizations (OrgRoleService).
export const roleServiceFactory = ({ secretsPermissionService, identityDAL, userDAL }: TRoleServiceFactoryDep) => {
  const getUserPermission = async (dto: TGetUserPermissionDTO) => {
    if (dto.scopeData.scope === AccessScope.Project) {
      const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
        actor: dto.actor,
        projectId: dto.scopeData.projectId
      });

      const assumedPrivilegeDetailsCtx = requestContext.get(RequestContextKey.AssumedPrivilegeDetails);
      const isAssumingPrivilege = assumedPrivilegeDetailsCtx?.projectId === dto.scopeData.projectId;
      const assumedPrivilegeDetails = isAssumingPrivilege
        ? {
            actorId: assumedPrivilegeDetailsCtx?.actorId,
            actorType: assumedPrivilegeDetailsCtx?.actorType,
            actorName: "",
            actorEmail: ""
          }
        : undefined;

      if (assumedPrivilegeDetails?.actorType === ActorType.IDENTITY) {
        const identityDetails = await requestMemoize(
          requestMemoKeys.identityFindById(assumedPrivilegeDetails.actorId),
          () => identityDAL.findById(assumedPrivilegeDetails.actorId)
        );
        if (!identityDetails)
          throw new NotFoundError({ message: `Identity with ID ${assumedPrivilegeDetails.actorId} not found` });
        assumedPrivilegeDetails.actorName = identityDetails.name;
      } else if (assumedPrivilegeDetails?.actorType === ActorType.USER) {
        const userDetails = await requestMemoize(requestMemoKeys.userFindById(assumedPrivilegeDetails.actorId), () =>
          userDAL.findById(assumedPrivilegeDetails.actorId)
        );
        if (!userDetails)
          throw new NotFoundError({ message: `User with ID ${assumedPrivilegeDetails.actorId} not found` });
        assumedPrivilegeDetails.actorName = `${userDetails?.firstName ?? ""} ${userDetails?.lastName ?? ""}`.trim();
        assumedPrivilegeDetails.actorEmail = userDetails?.email || "";
      }

      return {
        permissions: permission.pack(),
        memberships: membershipRows(permission.memberships),
        assumedPrivilegeDetails
      };
    }

    throw new BadRequestError({ message: "Invalid scope defined" });
  };

  return {
    getUserPermission
  };
};

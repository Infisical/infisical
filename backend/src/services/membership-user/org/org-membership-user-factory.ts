import { AccessScope } from "@app/db/schemas";
import {
  OrgPermissionMemberActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { InternalServerError } from "@app/lib/errors";
import { isCustomOrgRole } from "@app/services/org/org-role-fns";

import { TMembershipUserScopeReadFactory } from "../membership-user-types";

type TOrgMembershipUserScopeFactoryDep = {
  orgPermissionService: TOrgPermissionService;
};

export const newOrgMembershipUserFactory = ({
  orgPermissionService
}: TOrgMembershipUserScopeFactoryDep): TMembershipUserScopeReadFactory => {
  const getScopeField: TMembershipUserScopeReadFactory["getScopeField"] = (dto) => {
    if (dto.scope === AccessScope.Organization) {
      return { key: "orgId" as const, value: dto.orgId };
    }
    throw new InternalServerError({ message: "Invalid scope provided for the org factory" });
  };

  const getScopeDatabaseFields: TMembershipUserScopeReadFactory["getScopeDatabaseFields"] = (dto) => {
    if (dto.scope === AccessScope.Organization) {
      return { scopeOrgId: dto.orgId };
    }
    throw new InternalServerError({ message: "Invalid scope provided for the org factory" });
  };

  const isCustomRole: TMembershipUserScopeReadFactory["isCustomRole"] = (role: string) => isCustomOrgRole(role);

  const onListMembershipUserGuard: TMembershipUserScopeReadFactory["onListMembershipUserGuard"] = async (dto) => {
    const permission = await orgPermissionService.getOrgPermission({ actor: dto.actor });
    permission.assert({ action: OrgPermissionMemberActions.Read, subject: OrgPermissionSubjects.Member });
  };

  const onGetMembershipUserByUserIdGuard: TMembershipUserScopeReadFactory["onGetMembershipUserByUserIdGuard"] = async (
    dto
  ) => {
    const permission = await orgPermissionService.getOrgPermission({ actor: dto.actor });
    permission.assert({ action: OrgPermissionMemberActions.Read, subject: OrgPermissionSubjects.Member });
  };

  return {
    onListMembershipUserGuard,
    onGetMembershipUserByUserIdGuard,
    getScopeField,
    getScopeDatabaseFields,
    isCustomRole
  };
};

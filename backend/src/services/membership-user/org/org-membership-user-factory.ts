import {
  OrgPermissionMemberActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { TMembershipUserScopeReadFactory } from "../membership-user-types";

type TOrgMembershipUserScopeFactoryDep = {
  orgPermissionService: TOrgPermissionService;
};

export const newOrgMembershipUserFactory = ({
  orgPermissionService
}: TOrgMembershipUserScopeFactoryDep): TMembershipUserScopeReadFactory => {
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
    onGetMembershipUserByUserIdGuard
  };
};

import { AccessScope } from "@app/db/schemas";
import {
  OrgPermissionMemberActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { InternalServerError } from "@app/lib/errors";
import {
  filterRolesNeedingPrivilegeBoundary,
  resolveMembershipRoleSlugs,
  toBoundsTargets
} from "@app/services/membership/membership-fns";
import { isCustomOrgRole } from "@app/services/org/org-role-fns";

import { TMembershipUserDALFactory } from "../membership-user-dal";
import { TMembershipUserScopeFactory } from "../membership-user-types";

type TOrgMembershipUserScopeFactoryDep = {
  orgPermissionService: TOrgPermissionService;
  membershipUserDAL: Pick<TMembershipUserDALFactory, "getUserById">;
};

export const newOrgMembershipUserFactory = ({
  orgPermissionService,
  membershipUserDAL
}: TOrgMembershipUserScopeFactoryDep): TMembershipUserScopeFactory => {
  const getScopeField: TMembershipUserScopeFactory["getScopeField"] = (dto) => {
    if (dto.scope === AccessScope.Organization) {
      return { key: "orgId" as const, value: dto.orgId };
    }
    throw new InternalServerError({ message: "Invalid scope provided for the org factory" });
  };

  const getScopeDatabaseFields: TMembershipUserScopeFactory["getScopeDatabaseFields"] = (dto) => {
    if (dto.scope === AccessScope.Organization) {
      return { scopeOrgId: dto.orgId };
    }
    throw new InternalServerError({ message: "Invalid scope provided for the org factory" });
  };

  const isCustomRole: TMembershipUserScopeFactory["isCustomRole"] = (role: string) => isCustomOrgRole(role);

  const onUpdateMembershipUserGuard: TMembershipUserScopeFactory["onUpdateMembershipUserGuard"] = async (dto) => {
    const permission = await orgPermissionService.getOrgPermission({ actor: dto.actor });
    permission.assert({ action: OrgPermissionMemberActions.Edit, subject: OrgPermissionSubjects.Member });

    const targetOps: { opAction: OrgPermissionMemberActions; baseMessage: string }[] = [];
    if (dto.data.roles.length || dto.data.metadata !== undefined)
      targetOps.push({
        opAction: OrgPermissionMemberActions.GrantPrivileges,
        baseMessage: "Failed to change the roles or attributes of this org member"
      });
    if (dto.data.isActive !== undefined)
      targetOps.push({
        opAction: OrgPermissionMemberActions.Edit,
        baseMessage: "Failed to change the activation status of this org member"
      });

    if (targetOps.length) {
      const targetMembership = await membershipUserDAL.getUserById({
        scopeData: dto.scopeData,
        userId: dto.selector.userId
      });
      const targetRoles = targetMembership ? resolveMembershipRoleSlugs(targetMembership.roles) : [];
      const targetPermissions = await orgPermissionService.getOrgPermissionByRoles({
        orgId: dto.actor.org.id,
        roles: targetRoles,
        ignoreUnresolvedRoles: true
      });

      for (const { opAction, baseMessage } of targetOps) {
        permission.assertBounds({
          actions: opAction,
          subject: OrgPermissionSubjects.Member,
          targets: toBoundsTargets(targetPermissions),
          message: baseMessage
        });
      }
    }

    const rolesToBound = filterRolesNeedingPrivilegeBoundary(dto.data.roles);
    if (rolesToBound.length) {
      const permissionRoles = await orgPermissionService.getOrgPermissionByRoles({
        orgId: dto.actor.org.id,
        roles: rolesToBound.map((el) => el.role)
      });

      permission.assertBounds({
        actions: OrgPermissionMemberActions.GrantPrivileges,
        subject: OrgPermissionSubjects.Member,
        targets: toBoundsTargets(permissionRoles),
        message: "Failed to assign the requested role to an existing org member"
      });
    }
  };

  const onDeleteMembershipUserGuard: TMembershipUserScopeFactory["onDeleteMembershipUserGuard"] = async (dto) => {
    const permission = await orgPermissionService.getOrgPermission({ actor: dto.actor });
    permission.assert({ action: OrgPermissionMemberActions.Delete, subject: OrgPermissionSubjects.Member });

    const targetMembership = await membershipUserDAL.getUserById({
      scopeData: dto.scopeData,
      userId: dto.selector.userId
    });
    const targetRoles = targetMembership ? resolveMembershipRoleSlugs(targetMembership.roles) : [];
    const targetPermissions = await orgPermissionService.getOrgPermissionByRoles({
      orgId: dto.actor.org.id,
      roles: targetRoles,
      ignoreUnresolvedRoles: true
    });

    permission.assertBounds({
      actions: OrgPermissionMemberActions.Delete,
      subject: OrgPermissionSubjects.Member,
      targets: toBoundsTargets(targetPermissions),
      message: "Failed to remove this member from the organization"
    });
  };

  const onListMembershipUserGuard: TMembershipUserScopeFactory["onListMembershipUserGuard"] = async (dto) => {
    const permission = await orgPermissionService.getOrgPermission({ actor: dto.actor });
    permission.assert({ action: OrgPermissionMemberActions.Read, subject: OrgPermissionSubjects.Member });
  };

  const onGetMembershipUserByUserIdGuard: TMembershipUserScopeFactory["onGetMembershipUserByUserIdGuard"] = async (
    dto
  ) => {
    const permission = await orgPermissionService.getOrgPermission({ actor: dto.actor });
    permission.assert({ action: OrgPermissionMemberActions.Read, subject: OrgPermissionSubjects.Member });
  };

  return {
    onUpdateMembershipUserGuard,
    onDeleteMembershipUserGuard,
    onListMembershipUserGuard,
    onGetMembershipUserByUserIdGuard,
    getScopeField,
    getScopeDatabaseFields,
    isCustomRole
  };
};

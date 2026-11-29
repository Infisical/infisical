import { AccessScope, OrganizationActionScope } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import {
  OrgPermissionGroupActions,
  OrgPermissionSubjects,
  OrgPermissionSubOrgActions,
  TActorContextService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TGroupDALFactory } from "@app/ee/services/group/group-dal";
import { BadRequestError, InternalServerError, NotFoundError } from "@app/lib/errors";
import { resolveMembershipRoleSlugs, toBoundsTargets } from "@app/services/membership/membership-fns";
import { isCustomOrgRole } from "@app/services/org/org-role-fns";

import { TMembershipGroupDALFactory } from "../membership-group-dal";
import { TMembershipGroupScopeFactory } from "../membership-group-types";

type TOrgMembershipGroupScopeFactoryDep = {
  orgPermissionService: TOrgPermissionService;
  actorContextService: TActorContextService;
  groupDAL: Pick<TGroupDALFactory, "findById">;
  membershipGroupDAL: Pick<TMembershipGroupDALFactory, "getGroupById">;
};

export const newOrgMembershipGroupFactory = ({
  orgPermissionService,
  actorContextService,
  groupDAL,
  membershipGroupDAL
}: TOrgMembershipGroupScopeFactoryDep): TMembershipGroupScopeFactory => {
  const getScopeField: TMembershipGroupScopeFactory["getScopeField"] = (dto) => {
    if (dto.scope === AccessScope.Organization) {
      return { key: "orgId" as const, value: dto.orgId };
    }
    throw new InternalServerError({ message: "Invalid scope provided for the org factory" });
  };

  const getScopeDatabaseFields: TMembershipGroupScopeFactory["getScopeDatabaseFields"] = (dto) => {
    if (dto.scope === AccessScope.Organization) {
      return { scopeOrgId: dto.orgId };
    }
    throw new InternalServerError({ message: "Invalid scope provided for the org factory" });
  };

  const isCustomRole: TMembershipGroupScopeFactory["isCustomRole"] = (role: string) => isCustomOrgRole(role);

  const $assertCanLinkRootGroup = async (actor: TActorContext) => {
    const rootOrgActor = await actorContextService.forPrincipal({
      principal: actor.principal,
      orgId: actor.org.rootOrgId
    });
    const rootOrgPermission = await orgPermissionService.getOrgPermission({ actor: rootOrgActor });
    rootOrgPermission.assert({
      action: OrgPermissionSubOrgActions.LinkGroup,
      subject: OrgPermissionSubjects.SubOrganization
    });
  };

  const $getGroupInActorScope = async (actor: TActorContext, groupId: string) => {
    const group = await groupDAL.findById(groupId);
    if (!group || (group.orgId !== actor.org.id && group.orgId !== actor.org.rootOrgId)) {
      throw new NotFoundError({ message: `Group with ID '${groupId}' not found` });
    }
    return group;
  };

  const onDeleteMembershipGroupGuard: TMembershipGroupScopeFactory["onDeleteMembershipGroupGuard"] = async (dto) => {
    const permission = await orgPermissionService.getOrgPermission({
      actor: dto.actor,
      scope: OrganizationActionScope.ChildOrganization
    });
    permission.assert({ action: OrgPermissionGroupActions.Delete, subject: OrgPermissionSubjects.Groups });

    const group = await $getGroupInActorScope(dto.actor, dto.selector.groupId);
    if (group.orgId === dto.actor.org.id) {
      throw new BadRequestError({
        message: `Group '${group.name}' belongs to this organization and can't be unlinked from it. Delete the group instead.`
      });
    }
    await $assertCanLinkRootGroup(dto.actor);

    const targetMembership = await membershipGroupDAL.getGroupById({
      scopeData: dto.scopeData,
      groupId: dto.selector.groupId
    });
    const targetRoles = targetMembership ? resolveMembershipRoleSlugs(targetMembership.roles) : [];
    const targetPermissions = await orgPermissionService.getOrgPermissionByRoles({
      orgId: dto.actor.org.id,
      roles: targetRoles,
      ignoreUnresolvedRoles: true
    });

    permission.assertBounds({
      actions: OrgPermissionGroupActions.Delete,
      subject: OrgPermissionSubjects.Groups,
      targets: toBoundsTargets(targetPermissions),
      message: "Failed to remove a more privileged group from the organization"
    });

    return { group: { id: group.id, name: group.name } };
  };

  const onListMembershipGroupGuard: TMembershipGroupScopeFactory["onListMembershipGroupGuard"] = async (dto) => {
    const permission = await orgPermissionService.getOrgPermission({ actor: dto.actor });
    permission.assert({ action: OrgPermissionGroupActions.Read, subject: OrgPermissionSubjects.Groups });
  };

  const onGetMembershipGroupByGroupIdGuard: TMembershipGroupScopeFactory["onGetMembershipGroupByGroupIdGuard"] = async (
    dto
  ) => {
    const permission = await orgPermissionService.getOrgPermission({ actor: dto.actor });
    permission.assert({ action: OrgPermissionGroupActions.Read, subject: OrgPermissionSubjects.Groups });
  };

  return {
    onDeleteMembershipGroupGuard,
    onListMembershipGroupGuard,
    onGetMembershipGroupByGroupIdGuard,
    getScopeField,
    getScopeDatabaseFields,
    isCustomRole
  };
};

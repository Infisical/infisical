import { AccessScope, OrgMembershipStatus } from "@app/db/schemas";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { TPamPermissionService } from "@app/domains/pam/pam/ce/module";
import { Actor, Membership, TGroupMemberService } from "@app/domains/platform/access-control/ce/module";
import type { TGatewayConnectionService } from "@app/domains/platform/gateway/ce/module";
import { Meter, PlanFeature, TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionGroupActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  clearPersonalValuesInProjects,
  TClearPersonalValuesInProjectsDeps
} from "@app/ee/services/agent-vault-personal-value/agent-vault-personal-value-fns";
import { TEventBusService } from "@app/ee/services/event-bus/event-bus-service";
import { TPamAccountDALFactory } from "@app/ee/services/pam-account/pam-account-dal";
import { terminatePamSessionsLosingGroupAccess } from "@app/ee/services/pam-session/pam-session-access-fns";
import { TPamSessionDALFactory } from "@app/ee/services/pam-session/pam-session-dal";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { TActorInput } from "@app/lib/types";
import { TAdditionalPrivilegeDALFactory } from "@app/services/additional-privilege/additional-privilege-dal";
import { TAlertChannelRecipientDALFactory } from "@app/services/alert/alert-channel-recipient-dal";
import { prepareDeletedGroupAlertRecipientCleanup } from "@app/services/alert/alert-recipient-cleanup-fns";
import { TIdentityAccessTokenServiceFactory } from "@app/services/identity-access-token/identity-access-token-service";
import { TIdentityDALFactory } from "@app/services/identity/identity-dal";
import { TMembershipGroupDALFactory } from "@app/services/membership-group/membership-group-dal";
import { TMembershipGroupServiceFactory } from "@app/services/membership-group/membership-group-service";
import { TMembershipDALFactory } from "@app/services/membership/membership-dal";
import { emitGroupRemoved, toOrgMembershipActors } from "@app/services/org/org-membership-events";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TGroupDALFactory } from "./group-dal";
import { reapDeletedGroupFolderGrants } from "./group-folder-grant-fns";
import {
  TAddMachineIdentityToGroupDTO,
  TDeleteGroupDTO,
  TListGroupMachineIdentitiesDTO,
  TListGroupMembersDTO,
  TListGroupProjectsDTO,
  TListGroupUsersDTO,
  TRemoveMachineIdentityFromGroupDTO
} from "./group-types";
import { TIdentityGroupMembershipDALFactory } from "./identity-group-membership-dal";
import { TUserGroupMembershipDALFactory } from "./user-group-membership-dal";

type TGroupServiceFactoryDep = {
  userDAL: Pick<TUserDALFactory, "find" | "findOne" | "findById" | "findUserEncKeyByUserIdsBatch" | "transaction">;
  identityDAL: Pick<TIdentityDALFactory, "findOne" | "find" | "transaction">;
  identityGroupMembershipDAL: Pick<
    TIdentityGroupMembershipDALFactory,
    "find" | "delete" | "insertMany" | "filterProjectsByIdentityMembership"
  >;
  groupDAL: Pick<
    TGroupDALFactory,
    | "delete"
    | "findAllGroupPossibleUsers"
    | "findAllGroupPossibleMachineIdentities"
    | "findAllGroupPossibleMembers"
    | "findById"
    | "transaction"
    | "findAllGroupProjects"
    | "listAvailableGroups"
    | "getGroupsReferencingGroup"
    | "findGroupActorsAndOrgs"
    | "findGroupOrgIds"
  >;
  membershipGroupDAL: Pick<TMembershipGroupDALFactory, "find" | "getGroupById">;
  membershipDAL: Pick<TMembershipDALFactory, "find" | "findOne">;
  pamPermissionService: Pick<TPamPermissionService, "within">;
  userGroupMembershipDAL: Pick<
    TUserGroupMembershipDALFactory,
    "findOne" | "delete" | "filterProjectsByUserMembership" | "transaction" | "insertMany" | "find"
  >;
  orgPermissionService: TOrgPermissionService;
  additionalPrivilegeDAL: Pick<TAdditionalPrivilegeDALFactory, "delete">;
  licenseService: TLicenseService;
  usageMeteringService: TUsageMeteringService;
  identityAccessTokenService: Pick<TIdentityAccessTokenServiceFactory, "bumpIdentityRevocationVersion">;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "deleteByPrincipals" | "pruneOutOfScopeRecipients">;
  eventEmitter: TEventEmitter;
  membershipGroupService: Pick<TMembershipGroupServiceFactory, "detachGroupFromOrg" | "bumpIdentityRevocationVersions">;
  pamAccountDAL: Pick<TPamAccountDALFactory, "find">;
  pamSessionDAL: Pick<TPamSessionDALFactory, "find" | "update">;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPAMConnectionDetails" | "withProxy">;
  eventBusService: Pick<TEventBusService, "publish">;
  agentVaultPersonalValueDAL: TClearPersonalValuesInProjectsDeps["agentVaultPersonalValueDAL"];
  groupMemberService: Pick<TGroupMemberService, "within">;
};

export type TGroupServiceFactory = ReturnType<typeof groupServiceFactory>;

export const groupServiceFactory = ({
  identityDAL,
  membershipDAL,
  identityGroupMembershipDAL,
  userDAL,
  groupDAL,
  userGroupMembershipDAL,
  additionalPrivilegeDAL,
  orgPermissionService,
  licenseService,
  usageMeteringService,
  membershipGroupDAL,
  pamPermissionService,
  identityAccessTokenService,
  alertChannelRecipientDAL,
  eventEmitter,
  membershipGroupService,
  pamAccountDAL,
  pamSessionDAL,
  gatewayConnectionService,
  eventBusService,
  agentVaultPersonalValueDAL,
  groupMemberService
}: TGroupServiceFactoryDep) => {
  const pamSessionDeps = {
    pamPermissionService,
    pamAccountDAL,
    pamSessionDAL,
    userDAL,
    gatewayConnectionService,
    eventBusService
  };

  /**
   * Delete a group owned by the current organization.
   * Ensures the group is not linked by any sub-organizations before deleting.
   * Folder grant cleanup and the actor/org read run before the delete, the cascade wipes what they read.
   */
  const deleteOwnedGroup = async ({
    groupId,
    actorId,
    actorOrgId
  }: {
    groupId: string;
    actorId: string;
    actorOrgId: string;
  }) => {
    const referencingSubOrgs = await groupDAL.getGroupsReferencingGroup(groupId);
    if (referencingSubOrgs.length > 0) {
      const orgList = referencingSubOrgs.map((o) => `"${o.orgName}"`).join(", ");
      throw new BadRequestError({
        message: `Cannot delete this group because it is linked by sub-organizations. Unlink it from these sub-organizations first: ${orgList}.`
      });
    }

    let sendPamCancellations = () => {};

    const deletedGroup = await groupDAL.transaction(async (tx) => {
      const finalizeAlertRecipients = await prepareDeletedGroupAlertRecipientCleanup(
        { userGroupMembershipDAL, alertChannelRecipientDAL },
        groupId,
        tx
      );

      await reapDeletedGroupFolderGrants(
        { userGroupMembershipDAL, identityGroupMembershipDAL, membershipGroupDAL, additionalPrivilegeDAL },
        groupId,
        tx
      );
      const { orgIds, userIds, identityIds } = await groupDAL.findGroupActorsAndOrgs(groupId, tx);
      const groupProjectIds = (
        await membershipGroupDAL.find({ scope: AccessScope.Project, actorGroupId: groupId }, { tx })
      ).map((membership) => membership.scopeProjectId as string);
      await emitGroupRemoved(
        eventEmitter,
        { groupId, orgIds, members: toOrgMembershipActors({ userIds, identityIds }) },
        tx
      );

      const [deleted] = await groupDAL.delete(
        {
          id: groupId,
          orgId: actorOrgId
        },
        tx
      );

      await finalizeAlertRecipients();

      // After the delete has cascaded to the group's grants and member rows, so the clear keeps only the values of
      // members who still hold the bundle another way.
      await clearPersonalValuesInProjects(
        { agentVaultPersonalValueDAL, userGroupMembershipDAL, identityGroupMembershipDAL },
        { projectIds: [...new Set(groupProjectIds)], userIds, identityIds },
        tx
      );

      sendPamCancellations = await terminatePamSessionsLosingGroupAccess({
        userIds,
        identityIds,
        actorId,
        ...pamSessionDeps,
        tx
      });

      return deleted;
    });

    sendPamCancellations();

    return deletedGroup;
  };

  const deleteGroup = async ({ id, actor }: TDeleteGroupDTO) => {
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionGroupActions.Delete, subject: OrgPermissionSubjects.Groups });

    const plan = await licenseService.getPlan(actor.org.id);

    if (!plan.has(PlanFeature.Groups))
      throw new BadRequestError({
        message: "Failed to delete group due to plan restriction. Upgrade plan to delete group."
      });

    const groupMembership = await membershipGroupDAL.getGroupById({
      scopeData: { scope: AccessScope.Organization, orgId: actor.org.id },
      groupId: id
    });
    if (!groupMembership?.group) {
      throw new NotFoundError({ message: `Cannot find group with ID ${id}` });
    }
    const { group } = groupMembership;

    const targetRoles = Membership.boundedSlugsOf(groupMembership.roles);
    const targetPermissions = await orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: targetRoles,
      ignoreUnresolvedRoles: true
    });

    permission.assertOutranks({
      actions: OrgPermissionGroupActions.Delete,
      subject: OrgPermissionSubjects.Groups,
      held: targetPermissions,
      message: "Failed to delete a more privileged group"
    });

    const isLinkedGroup = group.orgId !== actor.org.id;

    if (isLinkedGroup) {
      const unlinkedGroup = await groupDAL.findById(id);
      const { identityIdsLosingOrgAccess, sendPamCancellations } = await groupDAL.transaction((tx) =>
        membershipGroupService.detachGroupFromOrg({ groupId: id, orgId: actor.org.id, actorId: actor.principal.id }, tx)
      );
      sendPamCancellations();
      await membershipGroupService.bumpIdentityRevocationVersions(identityIdsLosingOrgAccess);
      // Removing the group drops its members from any project it was on.
      usageMeteringService.emit(actor.org.id, Meter.SecretIdentities);
      usageMeteringService.emit(actor.org.id, Meter.PamIdentities);
      return { group: unlinkedGroup, isUnlinked: true };
    }

    const deletedGroup = await deleteOwnedGroup({ groupId: id, actorId: actor.principal.id, actorOrgId: actor.org.id });
    // Deleting the group drops its members from any project it was on.
    usageMeteringService.emit(actor.org.id, Meter.SecretIdentities);
    usageMeteringService.emit(actor.org.id, Meter.PamIdentities);
    return { group: deletedGroup, isUnlinked: false };
  };

  const listGroupUsers = async ({ id, offset, limit, username, actor, search, filter }: TListGroupUsersDTO) => {
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionGroupActions.Read, subject: OrgPermissionSubjects.Groups });

    const groupMembership = await membershipGroupDAL.getGroupById({
      scopeData: { scope: AccessScope.Organization, orgId: actor.org.id },
      groupId: id
    });
    if (!groupMembership?.group) {
      throw new NotFoundError({ message: `Failed to find group with ID ${id}` });
    }
    const { group } = groupMembership;

    const { members, totalCount } = await groupDAL.findAllGroupPossibleUsers({
      orgId: group.orgId,
      groupId: group.id,
      offset,
      limit,
      username,
      search,
      filter
    });

    return { users: members, totalCount };
  };

  const listGroupMachineIdentities = async ({
    id,
    offset,
    limit,
    actor,
    search,
    filter
  }: TListGroupMachineIdentitiesDTO) => {
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionGroupActions.Read, subject: OrgPermissionSubjects.Groups });

    const groupMembership = await membershipGroupDAL.getGroupById({
      scopeData: { scope: AccessScope.Organization, orgId: actor.org.id },
      groupId: id
    });
    if (!groupMembership?.group) {
      throw new NotFoundError({ message: `Failed to find group with ID ${id}` });
    }
    const { group } = groupMembership;

    const { machineIdentities, totalCount } = await groupDAL.findAllGroupPossibleMachineIdentities({
      orgId: group.orgId,
      groupId: group.id,
      offset,
      limit,
      search,
      filter
    });

    return { machineIdentities, totalCount };
  };

  const listGroupMembers = async ({
    id,
    offset,
    limit,
    search,
    orderBy,
    orderDirection,
    memberTypeFilter,
    actor
  }: TListGroupMembersDTO) => {
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionGroupActions.Read, subject: OrgPermissionSubjects.Groups });

    const groupMembership = await membershipGroupDAL.getGroupById({
      scopeData: { scope: AccessScope.Organization, orgId: actor.org.id },
      groupId: id
    });
    if (!groupMembership?.group) {
      throw new NotFoundError({ message: `Failed to find group with ID ${id}` });
    }
    const { group } = groupMembership;

    const { members, totalCount } = await groupDAL.findAllGroupPossibleMembers({
      orgId: group.orgId,
      groupId: group.id,
      offset,
      limit,
      search,
      orderBy,
      orderDirection,
      memberTypeFilter
    });

    return { members, totalCount };
  };

  const listGroupProjects = async ({
    id,
    offset,
    limit,
    search,
    filter,
    orderBy,
    orderDirection,
    actor
  }: TListGroupProjectsDTO) => {
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionGroupActions.Read, subject: OrgPermissionSubjects.Groups });

    const groupMembership = await membershipGroupDAL.getGroupById({
      scopeData: { scope: AccessScope.Organization, orgId: actor.org.id },
      groupId: id
    });
    if (!groupMembership?.group) {
      throw new NotFoundError({ message: `Failed to find group with ID ${id}` });
    }
    const { group } = groupMembership;

    const { projects, totalCount } = await groupDAL.findAllGroupProjects({
      orgId: actor.org.id,
      groupId: group.id,
      offset,
      limit,
      search,
      filter,
      orderBy,
      orderDirection
    });

    return { projects, totalCount };
  };

  const listAvailableGroups = async ({ actor, rootOrgId }: TActorInput & { rootOrgId: string }) => {
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionGroupActions.Read, subject: OrgPermissionSubjects.Groups });

    return groupDAL.listAvailableGroups(actor.org.id, rootOrgId);
  };

  // Joining/leaving this group changes the identity's effective org
  // access only in orgs where the group holds a membership row and the identity
  // has no direct access.
  const groupMembershipAffectsIdentityOrgAccess = async (groupId: string, identityId: string) => {
    const groupOrgMemberships = await membershipDAL.find({
      scope: AccessScope.Organization,
      actorGroupId: groupId
    });
    if (groupOrgMemberships.length === 0) return false;

    const identityDirectMemberships = await membershipDAL.find({
      scope: AccessScope.Organization,
      actorIdentityId: identityId
    });
    const directOrgIds = new Set(
      identityDirectMemberships
        .filter((membership) => !membership.status || membership.status === OrgMembershipStatus.Accepted)
        .map((membership) => membership.scopeOrgId)
    );
    return groupOrgMemberships.some((membership) => !directOrgIds.has(membership.scopeOrgId));
  };

  const addMachineIdentityToGroup = async ({ id, identityId, actor }: TAddMachineIdentityToGroupDTO) => {
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionGroupActions.Edit, subject: OrgPermissionSubjects.Groups });

    // check if group with slug exists
    const groupMembership = await membershipGroupDAL.getGroupById({
      scopeData: {
        scope: AccessScope.Organization,
        orgId: actor.org.id
      },
      groupId: id
    });

    if (!groupMembership)
      throw new NotFoundError({
        message: `Failed to find group with ID ${id}`
      });

    if (groupMembership.group.orgId !== actor.org.id) {
      throw new ForbiddenRequestError({
        message: `Group '${groupMembership.group.slug}' is owned by a parent organization. Its members must be managed from that organization.`
      });
    }

    const groupRoles = Membership.boundedSlugsOf(groupMembership.roles);
    const rolePermissionDetails = await orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: groupRoles,
      ignoreUnresolvedRoles: true
    });

    permission.assertOutranks({
      actions: OrgPermissionGroupActions.AddIdentities,
      subject: OrgPermissionSubjects.Groups,
      held: rolePermissionDetails,
      message: "Failed to add identity to more privileged group"
    });

    const identityMembership = await membershipDAL.findOne({
      scope: AccessScope.Organization,
      scopeOrgId: groupMembership.group.orgId,
      actorIdentityId: identityId
    });

    if (!identityMembership) {
      throw new NotFoundError({ message: `Identity with id ${identityId} is not part of the organization` });
    }

    const { group } = groupMembership;
    await identityDAL.transaction(async (tx) => {
      const added = await groupMemberService.within(sealKnexTransaction(tx)).addMembers({
        group: { id: group.id, orgId: group.orgId, rootOrgId: actor.org.rootOrgId },
        members: [{ actor: Actor.identity(identityId), isPending: false }]
      });
      if (!added.length) {
        throw new BadRequestError({ message: `Identity is already part of the group ${group.slug}` });
      }
    });
    // This identity may now be in a secret-manager or PAM project through this group.
    usageMeteringService.emit(group.orgId, Meter.SecretIdentities);
    usageMeteringService.emit(group.orgId, Meter.PamIdentities);

    // Gaining a group can restore the identity's effective org access, so cached
    // membership denies must re-check. Skipped when the group grants no org the
    // identity lacks directly.
    if (await groupMembershipAffectsIdentityOrgAccess(id, identityId)) {
      await identityAccessTokenService.bumpIdentityRevocationVersion({ identityId });
    }

    return { identity: { id: identityId }, group: groupMembership.group };
  };

  const removeMachineIdentityFromGroup = async ({ id, identityId, actor }: TRemoveMachineIdentityFromGroupDTO) => {
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionGroupActions.Edit, subject: OrgPermissionSubjects.Groups });

    const groupMembership = await membershipGroupDAL.getGroupById({
      scopeData: {
        scope: AccessScope.Organization,
        orgId: actor.org.id
      },
      groupId: id
    });

    if (!groupMembership)
      throw new NotFoundError({
        message: `Failed to find group with ID ${id}`
      });

    if (groupMembership.group.orgId !== actor.org.id) {
      throw new ForbiddenRequestError({
        message: `Group '${groupMembership.group.slug}' is owned by a parent organization. Its members must be managed from that organization.`
      });
    }

    const groupRoles = Membership.boundedSlugsOf(groupMembership.roles);
    const rolePermissionDetails = await orgPermissionService.getOrgPermissionByRoles({
      orgId: actor.org.id,
      roles: groupRoles,
      ignoreUnresolvedRoles: true
    });

    permission.assertOutranks({
      actions: OrgPermissionGroupActions.RemoveIdentities,
      subject: OrgPermissionSubjects.Groups,
      held: rolePermissionDetails,
      message: "Failed to remove identity from more privileged group"
    });

    const identityMembership = await membershipDAL.findOne({
      scope: AccessScope.Organization,
      scopeOrgId: groupMembership.group.orgId,
      actorIdentityId: identityId
    });

    if (!identityMembership) {
      throw new NotFoundError({ message: `Identity with id ${identityId} is not part of the organization` });
    }

    const { group } = groupMembership;
    await identityDAL.transaction(async (tx) => {
      const removed = await groupMemberService
        .within(sealKnexTransaction(tx))
        .removeMembers({ groupId: group.id, actors: [Actor.identity(identityId)] });
      if (!removed.length) {
        throw new ForbiddenRequestError({ message: `Machine identities are not part of the group ${group.slug}` });
      }
    });
    // This identity may have left a secret-manager or PAM project it only reached through this group.
    usageMeteringService.emit(group.orgId, Meter.SecretIdentities);
    usageMeteringService.emit(group.orgId, Meter.PamIdentities);

    // Losing a group can remove the identity's effective org access. Skipped when
    // the group granted no org the identity lacks directly
    if (await groupMembershipAffectsIdentityOrgAccess(id, identityId)) {
      await identityAccessTokenService.bumpIdentityRevocationVersion({ identityId });
    }

    return { identity: { id: identityId }, group: groupMembership.group };
  };

  return {
    deleteGroup,
    listGroupUsers,
    listGroupMachineIdentities,
    listGroupMembers,
    listGroupProjects,
    listAvailableGroups,
    addMachineIdentityToGroup,
    removeMachineIdentityFromGroup
  };
};

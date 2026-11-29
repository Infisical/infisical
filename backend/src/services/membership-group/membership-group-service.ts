import { Knex } from "knex";

import { AccessScope, RESOURCE_SCOPE } from "@app/db/schemas";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { TPamPermissionService } from "@app/domains/pam/pam/ce/module";
import { ActorRef } from "@app/domains/platform/access-control/ce/module";
import { Meter, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TActorContextService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { ProjectMemberKind, TProjectMembershipService } from "@app/domains/platform/projects/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import { TGroupDALFactory } from "@app/ee/services/group/group-dal";
import { reapOrphanedFolderGrants } from "@app/ee/services/group/group-folder-grant-fns";
import { TIdentityGroupMembershipDALFactory } from "@app/ee/services/group/identity-group-membership-dal";
import { TUserGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { TPamAccountDALFactory } from "@app/ee/services/pam-account/pam-account-dal";
import { terminatePamSessionsLosingGroupAccess } from "@app/ee/services/pam-session/pam-session-access-fns";
import { TPamSessionDALFactory } from "@app/ee/services/pam-session/pam-session-dal";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { SearchResourceOperators } from "@app/lib/search-resource/search";
import { ApprovalPolicyScope, ApprovalPolicyType } from "@app/services/approval-policy/approval-policy-enums";
import { TIdentityAccessTokenServiceFactory } from "@app/services/identity-access-token/identity-access-token-service";
import { emitGroupLinkRemoved, toOrgMembershipActors } from "@app/services/org/org-membership-events";

import { TAdditionalPrivilegeDALFactory } from "../additional-privilege/additional-privilege-dal";
import { TAlertChannelRecipientDALFactory } from "../alert/alert-channel-recipient-dal";
import { TApprovalPolicyDALFactory } from "../approval-policy/approval-policy-dal";
import { TApprovalRequestDALFactory } from "../approval-policy/approval-request-dal";
import { TApplicationMembershipCleanupServiceFactory } from "../membership/application-membership-cleanup-service";
import { TMembershipRoleDALFactory } from "../membership/membership-role-dal";
import { TOrgDALFactory } from "../org/org-dal";
import { ApplicationMemberKind } from "../pki-application/pki-application-types";
import { TUserDALFactory } from "../user/user-dal";
import { TMembershipGroupDALFactory } from "./membership-group-dal";
import {
  TCreateMembershipGroupDTO,
  TDeleteMembershipGroupDTO,
  TGetMembershipGroupByGroupIdDTO,
  TListMembershipGroupDTO,
  TUpdateMembershipGroupDTO
} from "./membership-group-types";
import { newOrgMembershipGroupFactory } from "./org/org-membership-group-factory";
import { newProjectMembershipGroupFactory } from "./project/project-membership-group-factory";

type TMembershipGroupServiceFactoryDep = {
  projectMembershipService: Pick<
    TProjectMembershipService,
    "assertRolesAllowed" | "authorizeAdd" | "authorizeUpdate" | "authorizeRemoval" | "within"
  >;
  membershipGroupDAL: TMembershipGroupDALFactory;
  membershipRoleDAL: Pick<TMembershipRoleDALFactory, "insertMany" | "delete" | "find">;
  approvalPolicyDAL: Pick<
    TApprovalPolicyDALFactory,
    "findPoliciesWhereSubjectIsApprover" | "deleteStepApproversBySubject" | "deleteBypassersBySubject"
  >;
  approvalRequestDAL: Pick<TApprovalRequestDALFactory, "findOpenSecretChangeRequestsWhereSubjectIsApprover">;
  orgPermissionService: TOrgPermissionService;
  secretsPermissionService: TSecretsPermissionService;
  actorContextService: TActorContextService;
  orgDAL: TOrgDALFactory;
  groupDAL: Pick<TGroupDALFactory, "findById">;
  usageMeteringService: TUsageMeteringService;
  applicationMembershipCleanupService: Pick<
    TApplicationMembershipCleanupServiceFactory,
    "cleanupActorApplicationMemberships"
  >;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "pruneOutOfScopeRecipients">;
  additionalPrivilegeDAL: Pick<TAdditionalPrivilegeDALFactory, "delete">;
  identityGroupMembershipDAL: Pick<TIdentityGroupMembershipDALFactory, "find" | "filterProjectsByIdentityMembership">;
  userGroupMembershipDAL: Pick<TUserGroupMembershipDALFactory, "find" | "filterProjectsByUserMembership">;
  identityAccessTokenService: Pick<TIdentityAccessTokenServiceFactory, "bumpIdentityRevocationVersion">;
  eventEmitter: TEventEmitter;
  pamPermissionService: Pick<TPamPermissionService, "within">;
  pamAccountDAL: Pick<TPamAccountDALFactory, "find">;
  pamSessionDAL: Pick<TPamSessionDALFactory, "find" | "update">;
  userDAL: Pick<TUserDALFactory, "findById">;
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPAMConnectionDetails">;
};

export type TMembershipGroupServiceFactory = ReturnType<typeof membershipGroupServiceFactory>;

export const membershipGroupServiceFactory = ({
  projectMembershipService,
  membershipGroupDAL,
  approvalPolicyDAL,
  approvalRequestDAL,
  membershipRoleDAL,
  orgDAL,
  orgPermissionService,
  secretsPermissionService,
  actorContextService,
  groupDAL,
  usageMeteringService,
  applicationMembershipCleanupService,
  alertChannelRecipientDAL,
  additionalPrivilegeDAL,
  identityGroupMembershipDAL,
  userGroupMembershipDAL,
  identityAccessTokenService,
  eventEmitter,
  pamPermissionService,
  pamAccountDAL,
  pamSessionDAL,
  userDAL,
  gatewayV2Service
}: TMembershipGroupServiceFactoryDep) => {
  const scopeFactory = {
    [AccessScope.Organization]: newOrgMembershipGroupFactory({
      orgPermissionService,
      actorContextService,
      groupDAL,
      membershipGroupDAL
    }),
    [AccessScope.Project]: newProjectMembershipGroupFactory({ secretsPermissionService })
  };

  // Group project memberships only: org group links are served by the Organizations domain.
  const $projectOf = (scopeData: TCreateMembershipGroupDTO["scopeData"]) => {
    if (scopeData.scope !== AccessScope.Project) throw new BadRequestError({ message: "Expected a project scope" });
    return scopeData.projectId;
  };

  // The group must be linked to the actor's org, and must exist.
  const $findLinkedGroup = async (groupId: string, orgId: string) => {
    const orgMembership = await membershipGroupDAL.findOne({
      actorGroupId: groupId,
      scopeOrgId: orgId,
      scope: AccessScope.Organization
    });
    if (!orgMembership) throw new BadRequestError({ message: `Group ${groupId} is missing organization membership` });
    const groupDetails = await groupDAL.findById(groupId);
    if (!groupDetails) throw new BadRequestError({ message: "Group details not found" });
    return { id: groupDetails.id, name: groupDetails.name };
  };

  const createMembership = async (dto: TCreateMembershipGroupDTO) => {
    const { scopeData, data } = dto;
    const projectId = $projectOf(scopeData);

    await projectMembershipService.assertRolesAllowed({ projectId, kind: ProjectMemberKind.Group, roles: data.roles });
    const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
      actor: dto.actor,
      projectId
    });
    let group = { id: data.groupId, name: "" };
    const addition = await projectMembershipService.authorizeAdd({
      actor: dto.actor,
      permission,
      projectId,
      kind: ProjectMemberKind.Group,
      roles: data.roles,
      checkTargets: async () => {
        group = await $findLinkedGroup(data.groupId, dto.actor.org.id);
        return [{ groupName: group.name }];
      }
    });

    const [added] = await membershipGroupDAL.transaction((tx) =>
      projectMembershipService.within(sealKnexTransaction(tx)).addMembers({
        addition,
        actors: [ActorRef.group(data.groupId)],
        ifAlreadyMember: "refuse"
      })
    );
    const { roles: _roles, ...membership } = added.toJSON();

    // Assigning a group to a project brings the group's users + identities into it, changing the meters.
    usageMeteringService.emit(scopeData.orgId, Meter.SecretIdentities);
    usageMeteringService.emit(scopeData.orgId, Meter.PamIdentities);
    return { membership, group };
  };

  const updateMembership = async (dto: TUpdateMembershipGroupDTO) => {
    const { scopeData, data } = dto;
    const projectId = $projectOf(scopeData);
    const { groupId } = dto.selector;

    const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
      actor: dto.actor,
      projectId
    });
    let group = { id: groupId, name: "" };
    const change = await projectMembershipService.authorizeUpdate({
      actor: dto.actor,
      permission,
      projectId,
      kind: ProjectMemberKind.Group,
      member: ActorRef.group(groupId),
      roles: data.roles,
      isActive: data.isActive,
      checkTarget: async () => {
        group = await $findLinkedGroup(groupId, dto.actor.org.id);
        return { groupName: group.name };
      }
    });

    const membership = await membershipGroupDAL.transaction((tx) =>
      projectMembershipService.within(sealKnexTransaction(tx)).applyChange(change)
    );
    const { roles, ...row } = membership.toJSON();
    return { membership: { ...row, roles: roles.map((role) => ({ ...role, membershipId: row.id })) }, group };
  };

  // Unlinks a group from an org plus its project and resource rows there (or they'd keep granting access: resource
  // reads match group rows without checking the group still reaches the org) and folder grants members only had
  // through it. Members' own project rows are left to the reconcile consumer.
  const detachGroupFromOrg = async (
    {
      groupId,
      orgId,
      orgMembershipId,
      actorId
    }: { groupId: string; orgId: string; orgMembershipId?: string; actorId?: string },
    tx: Knex
  ) => {
    const groupUsers = await userGroupMembershipDAL.find({ groupId }, { tx });
    const groupIdentities = await identityGroupMembershipDAL.find({ groupId }, { tx });
    const groupProjectMemberships = await membershipGroupDAL.find(
      { actorGroupId: groupId, scopeOrgId: orgId, scope: AccessScope.Project },
      { tx }
    );
    const groupResourceMemberships = await membershipGroupDAL.find(
      { actorGroupId: groupId, scopeOrgId: orgId, scope: RESOURCE_SCOPE },
      { tx }
    );

    const userIds = groupUsers.map((membership) => membership.userId);
    const identityIds = groupIdentities.map((membership) => membership.identityId);
    const groupProjectIds = Array.from(
      new Set(groupProjectMemberships.map((membership) => membership.scopeProjectId).filter(Boolean) as string[])
    );
    // Sorted because the cleanup takes a per-project advisory lock for Agent Vault projects.
    const groupResourceProjectIds = Array.from(
      new Set(
        [...groupProjectMemberships, ...groupResourceMemberships]
          .map((membership) => membership.scopeProjectId)
          .filter(Boolean) as string[]
      )
    ).sort();

    const membershipIds = [...groupProjectMemberships.map((membership) => membership.id)];
    if (orgMembershipId) membershipIds.push(orgMembershipId);
    if (membershipIds.length) {
      await membershipRoleDAL.delete({ $in: { membershipId: membershipIds } }, tx);
      await membershipGroupDAL.delete({ $in: { id: membershipIds } }, tx);
    }

    for await (const projectId of groupResourceProjectIds) {
      await applicationMembershipCleanupService.cleanupActorApplicationMemberships(
        { projectId, actorKind: ApplicationMemberKind.Group, actorId: groupId },
        tx
      );
      await approvalPolicyDAL.deleteStepApproversBySubject(
        { projectId, scopeType: ApprovalPolicyScope.PamFolder, groupId },
        tx
      );
      await approvalPolicyDAL.deleteBypassersBySubject(
        { projectId, scopeType: ApprovalPolicyScope.PamFolder, groupId },
        tx
      );
    }

    await reapOrphanedFolderGrants(
      { userGroupMembershipDAL, identityGroupMembershipDAL, additionalPrivilegeDAL },
      {
        groupId,
        projectIdsByUserId: new Map(userIds.map((userId) => [userId, [...groupProjectIds]])),
        projectIdsByIdentityId: new Map(identityIds.map((identityId) => [identityId, [...groupProjectIds]]))
      },
      tx
    );

    await alertChannelRecipientDAL.pruneOutOfScopeRecipients({ groupIds: [groupId] }, tx);

    await emitGroupLinkRemoved(
      eventEmitter,
      { orgId, groupId, members: toOrgMembershipActors({ userIds, identityIds }) },
      tx
    );

    const sendPamCancellations = await terminatePamSessionsLosingGroupAccess({
      userIds,
      identityIds,
      actorId,
      pamPermissionService,
      pamAccountDAL,
      pamSessionDAL,
      userDAL,
      gatewayV2Service,
      tx
    });

    const stillReaching = identityIds.length
      ? await orgDAL.findActorsWithOrgAccess({ orgId, userIds: [], identityIds }, tx)
      : null;
    return {
      identityIdsLosingOrgAccess: identityIds.filter((id) => !stillReaching?.identityIds.has(id)),
      sendPamCancellations
    };
  };

  const bumpIdentityRevocationVersions = async (identityIds: string[]) => {
    for await (const identityId of identityIds) {
      await identityAccessTokenService.bumpIdentityRevocationVersion({ identityId });
    }
  };

  // Refuses removing a group that approves secret access or changes in the project, or has open requests to approve.
  const $assertNotProjectApprover = async (projectId: string, groupId: string) => {
    const secretAccessPolicies = await approvalPolicyDAL.findPoliciesWhereSubjectIsApprover({
      projectId,
      type: ApprovalPolicyType.SecretAccess,
      groupId
    });
    if (secretAccessPolicies.length > 0) {
      const policyNames = secretAccessPolicies.map((p) => p.name).join(", ");
      throw new BadRequestError({
        message: `Cannot remove group from project: group is an approver in access approval ${secretAccessPolicies.length > 1 ? "policies" : "policy"}: ${policyNames}`
      });
    }
    const secretChangePolicies = await approvalPolicyDAL.findPoliciesWhereSubjectIsApprover({
      projectId,
      type: ApprovalPolicyType.SecretChange,
      groupId
    });
    if (secretChangePolicies.length > 0) {
      const policyNames = secretChangePolicies.map((p) => p.name).join(", ");
      throw new BadRequestError({
        message: `Cannot remove group from project: group is an approver in secret approval ${secretChangePolicies.length > 1 ? "policies" : "policy"}: ${policyNames}`
      });
    }
    const openSecretChangeRequests = await approvalRequestDAL.findOpenSecretChangeRequestsWhereSubjectIsApprover({
      projectId,
      groupId
    });
    if (openSecretChangeRequests.length > 0) {
      const requestSlugs = openSecretChangeRequests.map((request) => request.slug).join(", ");
      throw new BadRequestError({
        message: `Cannot remove group from project: group is an approver on open secret approval ${openSecretChangeRequests.length > 1 ? "requests" : "request"}: ${requestSlugs}`
      });
    }
  };

  const $deleteProjectMembership = async (dto: TDeleteMembershipGroupDTO, externalTx?: Knex) => {
    const projectId = $projectOf(dto.scopeData);
    const { groupId } = dto.selector;

    const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({
      actor: dto.actor,
      projectId
    });
    let group = { id: groupId, name: "" };
    const removal = await projectMembershipService.authorizeRemoval({
      actor: dto.actor,
      permission,
      projectId,
      kind: ProjectMemberKind.Group,
      member: ActorRef.group(groupId),
      checkTarget: async () => {
        const groupDetails = await groupDAL.findById(groupId);
        if (!groupDetails) throw new BadRequestError({ message: "Group details not found" });
        group = { id: groupDetails.id, name: groupDetails.name };
        return { groupName: groupDetails.name };
      }
    });
    await $assertNotProjectApprover(projectId, groupId);

    const performDelete = async (tx: Knex) => {
      // Members' privileges in the project go with the group, unless another group still brings them in.
      const identityIds = (await identityGroupMembershipDAL.find({ groupId }, { tx })).map((el) => el.identityId);
      const identitiesStillInProject = identityIds.length
        ? await identityGroupMembershipDAL.filterProjectsByIdentityMembership(identityIds, groupId, [projectId], tx)
        : new Map<string, Set<string>>();
      const identityIdsToDelete = identityIds.filter((id) => !identitiesStillInProject.get(id)?.has(projectId));
      const userIds = (await userGroupMembershipDAL.find({ groupId }, { tx })).map((el) => el.userId);
      const usersStillInProject = userIds.length
        ? await userGroupMembershipDAL.filterProjectsByUserMembership(userIds, groupId, [projectId], tx)
        : new Map<string, Set<string>>();
      const userIdsToDelete = userIds.filter((id) => !usersStillInProject.get(id)?.has(projectId));

      const [removed] = await projectMembershipService.within(sealKnexTransaction(tx)).removeMembers({
        scope: removal.scope,
        membershipIds: [removal.membershipId],
        retainAdmin: removal.retainAdmin
      });
      // Removed by someone else since the check.
      if (!removed) throw new BadRequestError({ message: "Group doesn't have membership" });
      if (identityIdsToDelete.length) {
        await additionalPrivilegeDAL.delete({ projectId, $in: { actorIdentityId: identityIdsToDelete } }, tx);
      }
      if (userIdsToDelete.length) {
        await additionalPrivilegeDAL.delete({ projectId, $in: { actorUserId: userIdsToDelete } }, tx);
      }

      // After the membership delete: clearing Agent Vault personal values keeps them for anyone still a project admin.
      await applicationMembershipCleanupService.cleanupActorApplicationMemberships(
        { projectId, actorKind: ApplicationMemberKind.Group, actorId: groupId },
        tx
      );
      await alertChannelRecipientDAL.pruneOutOfScopeRecipients({ groupIds: [groupId] }, tx);
      const { roles: _roles, ...row } = removed.toJSON();
      return row;
    };

    const membership = externalTx
      ? await performDelete(externalTx)
      : await membershipGroupDAL.transaction(performDelete);

    // Removing a group from a project drops its users + identities from it, changing the meters.
    usageMeteringService.emit(dto.scopeData.orgId, Meter.SecretIdentities);
    usageMeteringService.emit(dto.scopeData.orgId, Meter.PamIdentities);
    return { membership, group };
  };

  const deleteMembership = async (dto: TDeleteMembershipGroupDTO, externalTx?: Knex) => {
    if (dto.scopeData.scope === AccessScope.Project) return $deleteProjectMembership(dto, externalTx);
    const { scopeData } = dto;
    const factory = scopeFactory[AccessScope.Organization];

    const { group } = await factory.onDeleteMembershipGroupGuard(dto);

    const scopeDatabaseFields = factory.getScopeDatabaseFields(dto.scopeData);
    const existingMembership = await membershipGroupDAL.findOne({
      scope: scopeData.scope,
      ...scopeDatabaseFields,
      actorGroupId: dto.selector.groupId
    });
    if (!existingMembership)
      throw new BadRequestError({
        message: "Group doesn't have membership"
      });

    if (existingMembership.actorGroupId === dto.actor.principal.id)
      throw new BadRequestError({
        message: "You can't delete your own membership"
      });

    const secretAccessPolicies = await approvalPolicyDAL.findPoliciesWhereSubjectIsApprover({
      organizationId: existingMembership.scopeOrgId,
      type: ApprovalPolicyType.SecretAccess,
      groupId: dto.selector.groupId
    });
    if (secretAccessPolicies.length > 0) {
      const policyNames = secretAccessPolicies.map((p) => p.name).join(", ");
      throw new BadRequestError({
        message: `Cannot remove group from organization: group is an approver in access approval ${secretAccessPolicies.length > 1 ? "policies" : "policy"}: ${policyNames}`
      });
    }

    let identityIdsLosingOrgAccess: string[] = [];
    let sendPamCancellations = () => {};
    const performDelete = async (tx: Knex) => {
      ({ identityIdsLosingOrgAccess, sendPamCancellations } = await detachGroupFromOrg(
        {
          groupId: dto.selector.groupId,
          orgId: existingMembership.scopeOrgId,
          orgMembershipId: existingMembership.id,
          actorId: dto.actor.principal.id
        },
        tx
      ));
      return existingMembership;
    };

    const membershipDoc = externalTx
      ? await performDelete(externalTx)
      : await membershipGroupDAL.transaction(performDelete);
    sendPamCancellations();
    await bumpIdentityRevocationVersions(identityIdsLosingOrgAccess);

    return { membership: membershipDoc, group };
  };

  const listMemberships = async (dto: TListMembershipGroupDTO) => {
    const { scopeData } = dto;
    const factory = scopeFactory[scopeData.scope];

    await factory.onListMembershipGroupGuard(dto);
    const memberships = await membershipGroupDAL.findGroups({
      scopeData,
      filter: {
        limit: dto.data.limit,
        offset: dto.data.offset,
        orderBy: dto.data.orderBy,
        orderDirection: dto.data.orderDirection,
        name: dto.data.search
          ? {
              [SearchResourceOperators.$contains]: dto.data.search
            }
          : undefined,
        role: dto.data.roles?.length
          ? {
              [SearchResourceOperators.$in]: dto.data.roles
            }
          : undefined
      }
    });
    return { memberships: memberships.data, totalCount: memberships.totalCount };
  };

  const getMembershipByGroupId = async (dto: TGetMembershipGroupByGroupIdDTO) => {
    const { scopeData, selector } = dto;
    const factory = scopeFactory[scopeData.scope];

    await factory.onGetMembershipGroupByGroupIdGuard(dto);
    const membership = await membershipGroupDAL.getGroupById({
      scopeData,
      groupId: selector.groupId
    });
    if (!membership) throw new NotFoundError({ message: `Group membership not found` });

    return { membership };
  };

  return {
    createMembership,
    updateMembership,
    deleteMembership,
    detachGroupFromOrg,
    bumpIdentityRevocationVersions,
    listMemberships,
    getMembershipByGroupId
  };
};

import { Knex } from "knex";

import { AccessScope, RESOURCE_SCOPE } from "@app/db/schemas";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { TPamPermissionService } from "@app/domains/pam/pam/ce/module";
import { Actor } from "@app/domains/platform/access-control/ce/module";
import { TAlertRecipientService } from "@app/domains/platform/alerting/ce/module";
import type { TGatewayConnectionService } from "@app/domains/platform/gateway/ce/module";
import { Meter, TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TAccessTokenService } from "@app/domains/platform/machine-identities/ce/module";
import { TOrgGroupMembershipService } from "@app/domains/platform/organizations/ce/module";
import { ProjectMemberKind, TProjectMembershipService } from "@app/domains/platform/project-management/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { TEventBusService } from "@app/ee/services/event-bus/event-bus-service";
import { TGroupDALFactory } from "@app/ee/services/group/group-dal";
import { reapOrphanedFolderGrants } from "@app/ee/services/group/group-folder-grant-fns";
import { TIdentityGroupMembershipDALFactory } from "@app/ee/services/group/identity-group-membership-dal";
import { TUserGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { TPamAccountDALFactory } from "@app/ee/services/pam-account/pam-account-dal";
import { terminatePamSessionsLosingGroupAccess } from "@app/ee/services/pam-session/pam-session-access-fns";
import { TPamSessionDALFactory } from "@app/ee/services/pam-session/pam-session-dal";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { getResourceLimits, ResourceLimit } from "@app/lib/resource-limits";
import { SearchResourceOperators } from "@app/lib/search-resource/search";
import { ApprovalPolicyScope, ApprovalPolicyType } from "@app/services/approval-policy/approval-policy-enums";
import { emitGroupLinkRemoved, toOrgMembershipActors } from "@app/services/org/org-membership-events";

import { TAdditionalPrivilegeDALFactory } from "../additional-privilege/additional-privilege-dal";
import { TApprovalPolicyDALFactory } from "../approval-policy/approval-policy-dal";
import { TApprovalRequestDALFactory } from "../approval-policy/approval-request-dal";
import { TApplicationMembershipCleanupServiceFactory } from "../membership/application-membership-cleanup-service";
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
import { newProjectMembershipGroupFactory } from "./project/project-membership-group-factory";

type TMembershipGroupServiceFactoryDep = {
  projectMembershipService: Pick<
    TProjectMembershipService,
    "assertRolesAllowed" | "authorizeAdd" | "authorizeUpdate" | "authorizeRemoval" | "within"
  >;
  orgGroupMembershipService: Pick<TOrgGroupMembershipService, "authorizeGroupUnlink" | "within">;
  membershipGroupDAL: TMembershipGroupDALFactory;
  approvalPolicyDAL: Pick<
    TApprovalPolicyDALFactory,
    "findPoliciesWhereSubjectIsApprover" | "deleteStepApproversBySubject" | "deleteBypassersBySubject"
  >;
  approvalRequestDAL: Pick<TApprovalRequestDALFactory, "findOpenSecretChangeRequestsWhereSubjectIsApprover">;
  secretsPermissionService: TSecretsPermissionService;
  orgDAL: TOrgDALFactory;
  groupDAL: Pick<TGroupDALFactory, "findById">;
  usageMeteringService: TUsageMeteringService;
  applicationMembershipCleanupService: Pick<
    TApplicationMembershipCleanupServiceFactory,
    "cleanupActorApplicationMemberships"
  >;
  alertRecipientService: Pick<TAlertRecipientService, "within">;
  additionalPrivilegeDAL: Pick<TAdditionalPrivilegeDALFactory, "delete">;
  identityGroupMembershipDAL: Pick<TIdentityGroupMembershipDALFactory, "find" | "filterProjectsByIdentityMembership">;
  userGroupMembershipDAL: Pick<TUserGroupMembershipDALFactory, "find" | "filterProjectsByUserMembership">;
  accessTokenService: Pick<TAccessTokenService, "bumpRevocationVersion">;
  eventEmitter: TEventEmitter;
  pamPermissionService: Pick<TPamPermissionService, "within">;
  pamAccountDAL: Pick<TPamAccountDALFactory, "find">;
  pamSessionDAL: Pick<TPamSessionDALFactory, "find" | "update">;
  userDAL: Pick<TUserDALFactory, "findById">;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPAMConnectionDetails" | "withProxy">;
  eventBusService: Pick<TEventBusService, "publish">;
  licenseService: Pick<TLicenseService, "getPlan">;
};

export type TMembershipGroupServiceFactory = ReturnType<typeof membershipGroupServiceFactory>;

export const membershipGroupServiceFactory = ({
  projectMembershipService,
  orgGroupMembershipService,
  membershipGroupDAL,
  approvalPolicyDAL,
  approvalRequestDAL,
  orgDAL,
  secretsPermissionService,
  groupDAL,
  usageMeteringService,
  applicationMembershipCleanupService,
  alertRecipientService,
  additionalPrivilegeDAL,
  identityGroupMembershipDAL,
  userGroupMembershipDAL,
  accessTokenService,
  eventEmitter,
  pamPermissionService,
  pamAccountDAL,
  pamSessionDAL,
  userDAL,
  gatewayConnectionService,
  eventBusService,
  licenseService
}: TMembershipGroupServiceFactoryDep) => {
  const projectFactory = newProjectMembershipGroupFactory({ secretsPermissionService });

  const $projectOf = (scopeData: TCreateMembershipGroupDTO["scopeData"]) => {
    if (scopeData.scope !== AccessScope.Project) throw new BadRequestError({ message: "Expected a project scope" });
    return scopeData.projectId;
  };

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
    let group = { id: data.groupId, name: "" };
    const addition = await projectMembershipService.authorizeAdd({
      actor: dto.actor,
      projectId,
      kind: ProjectMemberKind.Group,
      roles: data.roles,
      checkTargets: async () => {
        group = await $findLinkedGroup(data.groupId, dto.actor.org.id);
        return [{ member: Actor.group(data.groupId), fields: { groupName: group.name } }];
      }
    });

    const resourceLimits = await getResourceLimits(licenseService, dto.actor.org.id);
    const [added] = await membershipGroupDAL.transaction(async (tx) => {
      if (resourceLimits.max(ResourceLimit.GroupMembershipsPerProject) !== null) {
        resourceLimits.assertWithin({
          limit: ResourceLimit.GroupMembershipsPerProject,
          used: await membershipGroupDAL.countProjectGroups(projectId, tx),
          describe: (max) =>
            `This project already has the maximum of ${max} groups. Remove groups that no longer need access before adding another.`
        });
      }
      return projectMembershipService.within(sealKnexTransaction(tx)).addMembers({
        addition,
        ifAlreadyMember: "refuse"
      });
    });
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

    let group = { id: groupId, name: "" };
    const change = await projectMembershipService.authorizeUpdate({
      actor: dto.actor,
      projectId,
      kind: ProjectMemberKind.Group,
      member: Actor.group(groupId),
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
    { groupId, orgId, actorId }: { groupId: string; orgId: string; actorId?: string },
    tx: Knex
  ) => {
    // Locked before the group's project rows are read: a project being created from a template either finishes
    // first, so its row is read and removed here, or waits and then sees the group unlinked.
    await membershipGroupDAL.lockOrgLink({ groupId, orgId }, tx);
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

    await orgGroupMembershipService
      .within(sealKnexTransaction(tx))
      .unlinkGroup({ orgId, groupId, projectIds: groupProjectIds });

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

    await alertRecipientService.within(sealKnexTransaction(tx)).pruneOutOfScope({ groupIds: [groupId] });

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
      gatewayConnectionService,
      eventBusService,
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
      await accessTokenService.bumpRevocationVersion(identityId);
    }
  };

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

    let group = { id: groupId, name: "" };
    const removal = await projectMembershipService.authorizeRemoval({
      actor: dto.actor,
      projectId,
      kind: ProjectMemberKind.Group,
      member: Actor.group(groupId),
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
      await alertRecipientService.within(sealKnexTransaction(tx)).pruneOutOfScope({ groupIds: [groupId] });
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

    const { group } = await orgGroupMembershipService.authorizeGroupUnlink({
      actor: dto.actor,
      groupId: dto.selector.groupId
    });

    const existingMembership = await membershipGroupDAL.findOne({
      scope: scopeData.scope,
      scopeOrgId: scopeData.orgId,
      actorGroupId: dto.selector.groupId
    });
    // Unlinked by someone else since the check.
    if (!existingMembership)
      throw new BadRequestError({
        message: "Group doesn't have membership"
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

    await projectFactory.onListMembershipGroupGuard(dto);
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

    await projectFactory.onGetMembershipGroupByGroupIdGuard(dto);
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

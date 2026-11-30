import { Knex } from "knex";

import {
  AccessScope,
  ProjectMembershipRole,
  RESOURCE_SCOPE,
  TemporaryPermissionMode,
  TMembershipRolesInsert
} from "@app/db/schemas";
import { TPamPermissionService } from "@app/domains/pam/pam/ce/module";
import { Meter, PlanFeature, TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TActorContextService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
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
import { groupBy } from "@app/lib/fn";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { ms } from "@app/lib/ms";
import { SearchResourceOperators } from "@app/lib/search-resource/search";
import { ApprovalPolicyScope, ApprovalPolicyType } from "@app/services/approval-policy/approval-policy-enums";
import { TIdentityAccessTokenServiceFactory } from "@app/services/identity-access-token/identity-access-token-service";
import { emitGroupLinkRemoved, toOrgMembershipActors } from "@app/services/org/org-membership-events";

import { TAdditionalPrivilegeDALFactory } from "../additional-privilege/additional-privilege-dal";
import { TAlertChannelRecipientDALFactory } from "../alert/alert-channel-recipient-dal";
import { TApprovalPolicyDALFactory } from "../approval-policy/approval-policy-dal";
import { TApprovalRequestDALFactory } from "../approval-policy/approval-request-dal";
import { TApplicationMembershipCleanupServiceFactory } from "../membership/application-membership-cleanup-service";
import { lockMembershipsById } from "../membership/membership-dal";
import {
  assertProductWillRetainAdmin,
  assertSecretsTemporaryAccessAllowed,
  customRolesNeedRbacPlan,
  findAgentVaultRoleChange,
  findProjectKeepingBundleRoles,
  lockAgentVaultRoleChange,
  replaceMembershipRoles,
  withAgentVaultMemberAlias
} from "../membership/membership-fns";
import { TMembershipRoleDALFactory } from "../membership/membership-role-dal";
import { TOrgDALFactory } from "../org/org-dal";
import { ApplicationMemberKind } from "../pki-application/pki-application-types";
import { TProjectDALFactory } from "../project/project-dal";
import { TRoleDALFactory } from "../role/role-dal";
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
  membershipGroupDAL: TMembershipGroupDALFactory;
  membershipRoleDAL: Pick<TMembershipRoleDALFactory, "insertMany" | "delete" | "find">;
  approvalPolicyDAL: Pick<
    TApprovalPolicyDALFactory,
    "findPoliciesWhereSubjectIsApprover" | "deleteStepApproversBySubject" | "deleteBypassersBySubject"
  >;
  approvalRequestDAL: Pick<TApprovalRequestDALFactory, "findOpenSecretChangeRequestsWhereSubjectIsApprover">;
  roleDAL: Pick<TRoleDALFactory, "find" | "findById">;
  orgPermissionService: TOrgPermissionService;
  projectPermissionService: TProjectPermissionService;
  secretsPermissionService: TSecretsPermissionService;
  actorContextService: TActorContextService;
  orgDAL: TOrgDALFactory;
  groupDAL: Pick<TGroupDALFactory, "findById">;
  licenseService: TLicenseService;
  usageMeteringService: TUsageMeteringService;
  applicationMembershipCleanupService: Pick<
    TApplicationMembershipCleanupServiceFactory,
    "cleanupActorApplicationMemberships"
  >;
  projectDAL: Pick<TProjectDALFactory, "findById">;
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
  membershipGroupDAL,
  roleDAL,
  approvalPolicyDAL,
  approvalRequestDAL,
  membershipRoleDAL,
  orgDAL,
  orgPermissionService,
  projectPermissionService,
  secretsPermissionService,
  actorContextService,
  groupDAL,
  licenseService,
  usageMeteringService,
  applicationMembershipCleanupService,
  projectDAL,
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
    [AccessScope.Project]: newProjectMembershipGroupFactory({
      membershipGroupDAL,
      projectPermissionService,
      secretsPermissionService,
      groupDAL,
      projectDAL
    })
  };

  const createMembership = async (dto: TCreateMembershipGroupDTO) => {
    const { scopeData, data } = dto;
    const factory = scopeFactory[scopeData.scope];
    data.roles = await withAgentVaultMemberAlias({ projectDAL, roleDAL }, scopeData, data.roles);

    const hasNoPermanentRole = data.roles.every((el) => el.isTemporary);
    if (hasNoPermanentRole) {
      throw new BadRequestError({
        message: "Group must have at least one permanent role"
      });
    }
    const isInvalidTemporaryRole = data.roles.some((el) => {
      if (el.isTemporary) {
        if (!el.temporaryAccessStartTime || !el.temporaryRange) {
          return true;
        }
      }
      return false;
    });
    if (isInvalidTemporaryRole) {
      throw new BadRequestError({
        message: "Temporary role must have access start time and range"
      });
    }

    await assertSecretsTemporaryAccessAllowed({
      licenseService,
      projectDAL,
      scope: scopeData.scope,
      projectId: scopeData.scope === AccessScope.Project ? scopeData.projectId : undefined,
      orgId: scopeData.orgId,
      roles: data.roles
    });

    const scopeDatabaseFields = factory.getScopeDatabaseFields(dto.scopeData);

    const { group } = await factory.onCreateMembershipGroupGuard(dto);

    const customInputRoles = data.roles.filter((el) => factory.isCustomRole(el.role));
    const hasCustomRole = customInputRoles.length > 0;
    if (hasCustomRole) {
      const plan = await licenseService.getPlan(scopeData.orgId);
      if (!plan?.has(PlanFeature.Rbac) && (await customRolesNeedRbacPlan(projectDAL, scopeData)))
        throw new BadRequestError({
          message:
            "Failed to assign custom role to group due to plan RBAC restriction. Upgrade to Infisical Enterprise to assign custom roles."
        });
    }

    const scopeField = factory.getScopeField(dto.scopeData);
    const customRoles = hasCustomRole
      ? await roleDAL.find({
          [scopeField.key]: scopeField.value,
          $in: { slug: customInputRoles.map(({ role }) => role) }
        })
      : [];
    if (customRoles.length !== customInputRoles.length) {
      throw new NotFoundError({ message: "One or more custom roles not found" });
    }

    const customRolesGroupBySlug = groupBy(customRoles, ({ slug }) => slug);

    const membership = await membershipGroupDAL.transaction(async (tx) => {
      const existingMembership = await membershipGroupDAL.findOne(
        {
          scope: scopeData.scope,
          ...scopeDatabaseFields,
          actorGroupId: dto.data.groupId
        },
        tx
      );
      if (existingMembership)
        throw new BadRequestError({
          message: "Group is already a member"
        });

      const doc = await membershipGroupDAL.create(
        {
          scope: scopeData.scope,
          ...scopeDatabaseFields,
          actorGroupId: dto.data.groupId
        },
        tx
      );

      const roleDocs: TMembershipRolesInsert[] = [];
      data.roles.forEach((membershipRole) => {
        const isCustomRole = Boolean(customRolesGroupBySlug?.[membershipRole.role]?.[0]);
        if (membershipRole.isTemporary) {
          const relativeTimeInMs = membershipRole.temporaryRange ? ms(membershipRole.temporaryRange) : null;
          roleDocs.push({
            membershipId: doc.id,
            role: isCustomRole ? ProjectMembershipRole.Custom : membershipRole.role,
            customRoleId: customRolesGroupBySlug[membershipRole.role]
              ? customRolesGroupBySlug[membershipRole.role][0].id
              : null,
            isTemporary: true,
            temporaryMode: TemporaryPermissionMode.Relative,
            temporaryRange: membershipRole.temporaryRange,
            temporaryAccessStartTime: new Date(membershipRole.temporaryAccessStartTime as string),
            temporaryAccessEndTime: new Date(
              new Date(membershipRole.temporaryAccessStartTime as string).getTime() + (relativeTimeInMs as number)
            )
          });
        } else {
          roleDocs.push({
            membershipId: doc.id,
            role: isCustomRole ? ProjectMembershipRole.Custom : membershipRole.role,
            customRoleId: customRolesGroupBySlug[membershipRole.role]
              ? customRolesGroupBySlug[membershipRole.role][0].id
              : null
          });
        }
      });
      await membershipRoleDAL.insertMany(roleDocs, tx);
      return doc;
    });

    // Assigning a group to a project brings the group's users + identities into it, changing the meters.
    if (scopeData.scope === AccessScope.Project) {
      usageMeteringService.emit(scopeData.orgId, Meter.SecretIdentities);
      usageMeteringService.emit(scopeData.orgId, Meter.PamIdentities);
    }
    return { membership, group };
  };

  const updateMembership = async (dto: TUpdateMembershipGroupDTO) => {
    const { scopeData, data } = dto;
    const factory = scopeFactory[scopeData.scope];
    const keepBundleRolesInProjectId = await findProjectKeepingBundleRoles(projectDAL, scopeData, data.roles);
    data.roles = await withAgentVaultMemberAlias({ projectDAL, roleDAL }, scopeData, data.roles);

    const { group, ...checked } = await factory.onUpdateMembershipGroupGuard(dto);

    const customInputRoles = data.roles.filter((el) => factory.isCustomRole(el.role));
    const hasCustomRole = customInputRoles.length > 0;
    if (hasCustomRole) {
      const plan = await licenseService.getPlan(scopeData.orgId);
      if (!plan?.has(PlanFeature.Rbac) && (await customRolesNeedRbacPlan(projectDAL, scopeData)))
        throw new BadRequestError({
          message:
            "Failed to assign custom role to group due to plan RBAC restriction. Upgrade to Infisical Enterprise to assign custom roles."
        });
    }

    const hasNoPermanentRole = data.roles.every((el) => el.isTemporary);
    if (hasNoPermanentRole) {
      throw new BadRequestError({
        message: "Group must have at least one permanent role"
      });
    }
    const isInvalidTemporaryRole = data.roles.some((el) => {
      if (el.isTemporary) {
        if (!el.temporaryAccessStartTime || !el.temporaryRange) {
          return true;
        }
      }
      return false;
    });
    if (isInvalidTemporaryRole) {
      throw new BadRequestError({
        message: "Temporary role must have access start time and range"
      });
    }

    await assertSecretsTemporaryAccessAllowed({
      licenseService,
      projectDAL,
      scope: scopeData.scope,
      projectId: scopeData.scope === AccessScope.Project ? scopeData.projectId : undefined,
      orgId: scopeData.orgId,
      roles: data.roles
    });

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

    const scopeField = factory.getScopeField(dto.scopeData);
    const customRoles = hasCustomRole
      ? await roleDAL.find({
          [scopeField.key]: scopeField.value,
          $in: { slug: customInputRoles.map(({ role }) => role) }
        })
      : [];
    if (customRoles.length !== customInputRoles.length) {
      throw new NotFoundError({ message: "One or more custom roles not found" });
    }

    const customRolesGroupBySlug = groupBy(customRoles, ({ slug }) => slug);

    const agentVaultChange = await findAgentVaultRoleChange(
      { projectDAL, projectPermissionService },
      { scopeData, actor: dto.actor }
    );
    const membershipDoc = await membershipGroupDAL.transaction(async (tx) => {
      // Takes the lock replaceMembershipRoles needs to keep access bundle roles, which only Agent Vault projects have.
      await lockAgentVaultRoleChange(agentVaultChange, { membershipId: existingMembership.id, checked }, tx);
      const newIsActive = data.isActive ?? existingMembership.isActive;
      const newRolesHavePermanentAdmin =
        newIsActive && data.roles.some((r) => r.role === ProjectMembershipRole.Admin && !r.isTemporary);
      if (!newRolesHavePermanentAdmin && scopeData.scope === AccessScope.Project) {
        await assertProductWillRetainAdmin({
          project: await projectDAL.findById(scopeData.projectId, tx),
          excludeMembershipIds: [existingMembership.id],
          tx
        });
      }

      const doc =
        typeof data?.isActive === "undefined"
          ? existingMembership
          : await membershipGroupDAL.updateById(
              existingMembership.id,
              {
                isActive: data.isActive
              },
              tx
            );

      const roleDocs: TMembershipRolesInsert[] = [];
      data.roles.forEach((membershipRole) => {
        const isCustomRole = Boolean(customRolesGroupBySlug?.[membershipRole.role]?.[0]);
        if (membershipRole.isTemporary) {
          const relativeTimeInMs = membershipRole.temporaryRange ? ms(membershipRole.temporaryRange) : null;
          roleDocs.push({
            membershipId: doc.id,
            role: isCustomRole ? ProjectMembershipRole.Custom : membershipRole.role,
            customRoleId: customRolesGroupBySlug[membershipRole.role]
              ? customRolesGroupBySlug[membershipRole.role][0].id
              : null,
            isTemporary: true,
            temporaryMode: TemporaryPermissionMode.Relative,
            temporaryRange: membershipRole.temporaryRange,
            temporaryAccessStartTime: new Date(membershipRole.temporaryAccessStartTime as string),
            temporaryAccessEndTime: new Date(
              new Date(membershipRole.temporaryAccessStartTime as string).getTime() + (relativeTimeInMs as number)
            )
          });
        } else {
          roleDocs.push({
            membershipId: doc.id,
            role: isCustomRole ? ProjectMembershipRole.Custom : membershipRole.role,
            customRoleId: customRolesGroupBySlug[membershipRole.role]
              ? customRolesGroupBySlug[membershipRole.role][0].id
              : null
          });
        }
      });
      const roles = await replaceMembershipRoles(
        { membershipRoleDAL },
        { membershipId: doc.id, roleDocs, keepBundleRolesInProjectId },
        tx
      );
      return { ...doc, roles };
    });

    return { membership: membershipDoc, group };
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

  const deleteMembership = async (dto: TDeleteMembershipGroupDTO, externalTx?: Knex) => {
    const { scopeData } = dto;
    const factory = scopeFactory[scopeData.scope];

    const { group, ...checked } = await factory.onDeleteMembershipGroupGuard(dto);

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
      ...(existingMembership.scopeProjectId
        ? { projectId: existingMembership.scopeProjectId }
        : { organizationId: existingMembership.scopeOrgId }),
      type: ApprovalPolicyType.SecretAccess,
      groupId: dto.selector.groupId
    });
    if (secretAccessPolicies.length > 0) {
      const policyNames = secretAccessPolicies.map((p) => p.name).join(", ");
      throw new BadRequestError({
        message: `Cannot remove group from ${existingMembership.scopeProjectId ? "project" : "organization"}: group is an approver in access approval ${secretAccessPolicies.length > 1 ? "policies" : "policy"}: ${policyNames}`
      });
    }

    if (existingMembership.scopeProjectId) {
      const secretChangePolicies = await approvalPolicyDAL.findPoliciesWhereSubjectIsApprover({
        projectId: existingMembership.scopeProjectId,
        type: ApprovalPolicyType.SecretChange,
        groupId: dto.selector.groupId
      });
      if (secretChangePolicies.length > 0) {
        const policyNames = secretChangePolicies.map((p) => p.name).join(", ");
        throw new BadRequestError({
          message: `Cannot remove group from project: group is an approver in secret approval ${secretChangePolicies.length > 1 ? "policies" : "policy"}: ${policyNames}`
        });
      }

      const openSecretChangeRequests = await approvalRequestDAL.findOpenSecretChangeRequestsWhereSubjectIsApprover({
        projectId: existingMembership.scopeProjectId,
        groupId: dto.selector.groupId
      });
      if (openSecretChangeRequests.length > 0) {
        const requestSlugs = openSecretChangeRequests.map((request) => request.slug).join(", ");
        throw new BadRequestError({
          message: `Cannot remove group from project: group is an approver on open secret approval ${openSecretChangeRequests.length > 1 ? "requests" : "request"}: ${requestSlugs}`
        });
      }
    }

    let identityIdsLosingOrgAccess: string[] = [];
    let sendPamCancellations = () => {};
    const agentVaultChange = await findAgentVaultRoleChange(
      { projectDAL, projectPermissionService },
      { scopeData, actor: dto.actor }
    );
    const performDelete = async (tx: Knex) => {
      if (scopeData.scope === AccessScope.Project && existingMembership.scopeProjectId) {
        await lockAgentVaultRoleChange(agentVaultChange, { membershipId: existingMembership.id, checked }, tx);
        await assertProductWillRetainAdmin({
          project: await projectDAL.findById(existingMembership.scopeProjectId, tx),
          excludeMembershipIds: [existingMembership.id],
          tx
        });

        const projectId = existingMembership.scopeProjectId;
        const { groupId } = dto.selector;

        const identityMembers = await identityGroupMembershipDAL.find({ groupId }, { tx });
        let identityIdsToDelete: string[] = [];
        if (identityMembers.length) {
          const identityIds = identityMembers.map(({ identityId }) => identityId);
          const identitiesStillInProject = await identityGroupMembershipDAL.filterProjectsByIdentityMembership(
            identityIds,
            groupId,
            [projectId],
            tx
          );
          identityIdsToDelete = identityIds.filter(
            (identityId) => !identitiesStillInProject.get(identityId)?.has(projectId)
          );
        }

        const userMembers = await userGroupMembershipDAL.find({ groupId }, { tx });
        let userIdsToDelete: string[] = [];
        if (userMembers.length) {
          const userIds = userMembers.map(({ userId }) => userId);
          const usersStillInProject = await userGroupMembershipDAL.filterProjectsByUserMembership(
            userIds,
            groupId,
            [projectId],
            tx
          );
          userIdsToDelete = userIds.filter((userId) => !usersStillInProject.get(userId)?.has(projectId));
        }

        const [lockedMembership] = await lockMembershipsById([existingMembership.id], tx);
        if (lockedMembership) {
          if (identityIdsToDelete.length) {
            await additionalPrivilegeDAL.delete({ projectId, $in: { actorIdentityId: identityIdsToDelete } }, tx);
          }
          if (userIdsToDelete.length) {
            await additionalPrivilegeDAL.delete({ projectId, $in: { actorUserId: userIdsToDelete } }, tx);
          }
        }
      }

      if (scopeData.scope === AccessScope.Organization) {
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
      }

      await membershipRoleDAL.delete({ membershipId: existingMembership.id }, tx);
      const doc = await membershipGroupDAL.deleteById(existingMembership.id, tx);

      if (scopeData.scope === AccessScope.Project && existingMembership.scopeProjectId) {
        // After the membership delete: clearing Agent Vault personal values keeps them for anyone still a project admin.
        await applicationMembershipCleanupService.cleanupActorApplicationMemberships(
          {
            projectId: existingMembership.scopeProjectId,
            actorKind: ApplicationMemberKind.Group,
            actorId: dto.selector.groupId
          },
          tx
        );
      }

      await alertChannelRecipientDAL.pruneOutOfScopeRecipients({ groupIds: [dto.selector.groupId] }, tx);

      return doc;
    };

    const membershipDoc = externalTx
      ? await performDelete(externalTx)
      : await membershipGroupDAL.transaction(performDelete);
    sendPamCancellations();
    await bumpIdentityRevocationVersions(identityIdsLosingOrgAccess);

    // Removing a group from a project drops its users + identities from it, changing the meters.
    if (scopeData.scope === AccessScope.Project) {
      usageMeteringService.emit(existingMembership.scopeOrgId, Meter.SecretIdentities);
      usageMeteringService.emit(existingMembership.scopeOrgId, Meter.PamIdentities);
    }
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

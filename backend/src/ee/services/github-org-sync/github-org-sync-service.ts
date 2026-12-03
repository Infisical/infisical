/* eslint-disable @typescript-eslint/return-await */
/* eslint-disable no-await-in-loop */
import { Knex } from "knex";

import { AccessScope, OrganizationActionScope, OrgMembershipRole } from "@app/db/schemas";
import type { TGithubClient, TGithubTeamMember } from "@app/domains/domains";
import { TPamPermissionService } from "@app/domains/pam/pam/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { Meter, PlanFeature, TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { UserAliasType } from "@app/domains/platform/user-accounts/ce/module";
import {
  clearPersonalValuesInProjects,
  TClearPersonalValuesInProjectsDeps
} from "@app/ee/services/agent-vault-personal-value/agent-vault-personal-value-fns";
import { AuditLogInfo, EventType, TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import { TPamAccountDALFactory } from "@app/ee/services/pam-account/pam-account-dal";
import { terminatePamSessionsLosingGroupAccess } from "@app/ee/services/pam-session/pam-session-access-fns";
import { TPamSessionDALFactory } from "@app/ee/services/pam-session/pam-session-dal";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { groupBy } from "@app/lib/fn";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import { TAlertChannelRecipientDALFactory } from "@app/services/alert/alert-channel-recipient-dal";
import { TMembershipGroupDALFactory } from "@app/services/membership-group/membership-group-dal";
import { TMembershipRoleDALFactory } from "@app/services/membership/membership-role-dal";
import { TOrgMembershipDALFactory } from "@app/services/org-membership/org-membership-dal";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { emitGroupMembershipRemoved, toOrgMembershipActors } from "@app/services/org/org-membership-events";
import { TUserAliasDALFactory } from "@app/services/user-alias/user-alias-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TGroupDALFactory } from "../group/group-dal";
import { TIdentityGroupMembershipDALFactory } from "../group/identity-group-membership-dal";
import { TUserGroupMembershipDALFactory } from "../group/user-group-membership-dal";
import { TGithubOrgSyncDALFactory } from "./github-org-sync-dal";
import {
  TCreateGithubOrgSyncDTO,
  TDeleteGithubOrgSyncDTO,
  TSyncAllTeamsDTO,
  TSyncResult,
  TSyncUserGroupsDTO,
  TUpdateGithubOrgSyncDTO,
  TValidateGithubTokenDTO
} from "./github-org-sync-types";

const GITHUB_AUDIT_LOG_CONCURRENCY = 25;

type TGithubAlias = {
  externalId: string;
  userId: string;
  isEmailVerified?: boolean | null;
};

export const buildGithubMemberMatcher = (aliases: TGithubAlias[], activeUserIds: Set<string>) => {
  const userIdByGithubId = new Map(
    aliases.flatMap((alias) =>
      alias.isEmailVerified === true && activeUserIds.has(alias.userId)
        ? ([[alias.externalId, alias.userId]] as const)
        : []
    )
  );

  return (member: TGithubTeamMember) =>
    member.databaseId === null ? undefined : userIdByGithubId.get(String(member.databaseId));
};

export const mapGithubTeamsByName = <T extends { name: string }>(teams: T[]) => {
  const teamsByName = new Map<string, T>();

  teams.forEach((team) => {
    const normalizedName = team.name.toLowerCase();
    const existingTeam = teamsByName.get(normalizedName);
    if (existingTeam) {
      throw new BadRequestError({
        message: `GitHub teams '${existingTeam.name}' and '${team.name}' both map to the Infisical group '${normalizedName}'. Rename one of the GitHub teams, then run the sync again. No group changes were applied.`
      });
    }
    teamsByName.set(normalizedName, team);
  });

  return teamsByName;
};

type TGithubOrgSyncAuditChange = {
  action: "add" | "remove";
  groupId: string;
  groupName: string;
  userId: string;
  username: string;
};

export const createGithubOrgSyncAuditLogs = async ({
  auditLogService,
  auditLogInfo,
  orgId,
  githubOrgName,
  syncTrigger,
  changes
}: {
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  auditLogInfo: AuditLogInfo;
  orgId: string;
  githubOrgName: string;
  syncTrigger: "login" | "manual";
  changes: TGithubOrgSyncAuditChange[];
}) => {
  for (let offset = 0; offset < changes.length; offset += GITHUB_AUDIT_LOG_CONCURRENCY) {
    const batch = changes.slice(offset, offset + GITHUB_AUDIT_LOG_CONCURRENCY);
    await Promise.all(
      batch.map((change) =>
        auditLogService.createAuditLog({
          ...auditLogInfo,
          orgId,
          event: {
            type: change.action === "add" ? EventType.ADD_USER_TO_GROUP : EventType.REMOVE_USER_FROM_GROUP,
            metadata: {
              groupId: change.groupId,
              groupName: change.groupName,
              userId: change.userId,
              username: change.username,
              source: "github-org-sync",
              githubOrgName,
              syncTrigger
            }
          }
        })
      )
    );
  }
};

interface OrgMembershipWithUser {
  id: string;
  orgId: string;
  role: string;
  status: string;
  isActive: boolean;
  inviteEmail: string | null;
  user: {
    id: string;
    email: string;
    username: string | null;
    firstName: string | null;
    lastName: string | null;
  } | null;
}

interface GroupMembership {
  id: string;
  groupId: string;
  groupName: string;
  orgMembershipId: string;
  firstName: string | null;
  lastName: string | null;
}

export const assertGithubGroupMembersLinked = ({
  currentUserIds,
  linkedUserIds,
  activeUsers,
  noChangesApplied = false
}: {
  currentUserIds: Set<string>;
  linkedUserIds: Set<string>;
  activeUsers: { id: string; email: string }[];
  noChangesApplied?: boolean;
}) => {
  const unlinkedUserIds = [...currentUserIds].filter((userId) => !linkedUserIds.has(userId));
  if (!unlinkedUserIds.length) return;

  const emailsByUserId = new Map(activeUsers.map((user) => [user.id, user.email]));
  const reportLimit = 10;
  const listedMembers = unlinkedUserIds.slice(0, reportLimit).map((userId) => emailsByUserId.get(userId) ?? userId);
  const remainingCount = unlinkedUserIds.length - listedMembers.length;
  const remainingMessage = remainingCount > 0 ? ` and ${remainingCount} more` : "";
  const completionMessage = noChangesApplied ? " No changes were applied." : "";

  throw new BadRequestError({
    message: `GitHub team sync cannot safely reconcile ${unlinkedUserIds.length} existing group member${unlinkedUserIds.length === 1 ? "" : "s"} without a verified GitHub sign-in (${listedMembers.join(", ")}${remainingMessage}). Ask them to sign in with GitHub, or remove them from the corresponding Infisical groups, then run the sync again.${completionMessage}`
  });
};

type TGithubOrgSyncServiceFactoryDep = {
  githubClient: TGithubClient;
  githubOrgSyncDAL: TGithubOrgSyncDALFactory;
  orgPermissionService: TOrgPermissionService;
  kmsDataKeyService: TKmsDataKeyService;
  userGroupMembershipDAL: Pick<
    TUserGroupMembershipDALFactory,
    "find" | "findGroupMembershipsByUserIdInOrg" | "findGroupMembershipsByGroupIdInOrg" | "insertMany" | "delete"
  >;
  groupDAL: Pick<TGroupDALFactory, "insertMany" | "transaction" | "find" | "findGroupOrgIds">;
  membershipRoleDAL: Pick<TMembershipRoleDALFactory, "insertMany">;
  membershipGroupDAL: Pick<TMembershipGroupDALFactory, "insertMany" | "find">;
  identityGroupMembershipDAL: Pick<TIdentityGroupMembershipDALFactory, "find">;
  agentVaultPersonalValueDAL: TClearPersonalValuesInProjectsDeps["agentVaultPersonalValueDAL"];
  licenseService: TLicenseService;
  usageMeteringService: TUsageMeteringService;
  orgMembershipDAL: Pick<TOrgMembershipDALFactory, "findOrgMembershipById" | "findOrgMembershipsWithUsersByOrgId">;
  userAliasDAL: Pick<TUserAliasDALFactory, "find">;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "pruneOutOfScopeRecipients">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  orgDAL: Pick<TOrgDALFactory, "lockActorsForOrgAccess">;
  eventEmitter: TEventEmitter;
  pamPermissionService: Pick<TPamPermissionService, "within">;
  pamAccountDAL: Pick<TPamAccountDALFactory, "find">;
  pamSessionDAL: Pick<TPamSessionDALFactory, "find" | "update">;
  userDAL: Pick<TUserDALFactory, "findById">;
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPAMConnectionDetails">;
};

export type TGithubOrgSyncServiceFactory = ReturnType<typeof githubOrgSyncServiceFactory>;

export const githubOrgSyncServiceFactory = ({
  githubClient,
  githubOrgSyncDAL,
  orgPermissionService,
  kmsDataKeyService,
  userGroupMembershipDAL,
  groupDAL,
  licenseService,
  usageMeteringService,
  orgMembershipDAL,
  userAliasDAL,
  membershipRoleDAL,
  membershipGroupDAL,
  alertChannelRecipientDAL,
  auditLogService,
  orgDAL,
  eventEmitter,
  pamPermissionService,
  pamAccountDAL,
  pamSessionDAL,
  userDAL,
  gatewayV2Service,
  identityGroupMembershipDAL,
  agentVaultPersonalValueDAL
}: TGithubOrgSyncServiceFactoryDep) => {
  const pamSessionDeps = { pamPermissionService, pamAccountDAL, pamSessionDAL, userDAL, gatewayV2Service };

  // Run after the users' group rows are deleted in `tx`, so the clear keeps only the values of users who still hold
  // the bundle another way.
  const clearPersonalValuesForGroupExit = async (
    { groupIds, userIds }: { groupIds: string[]; userIds: string[] },
    tx: Knex
  ) => {
    if (!groupIds.length || !userIds.length) return;
    const groupProjectMemberships = await membershipGroupDAL.find(
      { scope: AccessScope.Project, $in: { actorGroupId: groupIds } },
      { tx }
    );
    await clearPersonalValuesInProjects(
      { agentVaultPersonalValueDAL, userGroupMembershipDAL, identityGroupMembershipDAL },
      {
        projectIds: [...new Set(groupProjectMemberships.map((membership) => membership.scopeProjectId as string))],
        userIds
      },
      tx
    );
  };

  const createGithubOrgSync = async ({
    githubOrgName,
    orgPermission,
    githubOrgAccessToken,
    isActive
  }: TCreateGithubOrgSyncDTO) => {
    const permission = await orgPermissionService.getOrgPermission({
      actor: orgPermission,
      scope: OrganizationActionScope.ParentOrganization
    });

    permission.assert({ action: OrgPermissionActions.Create, subject: OrgPermissionSubjects.GithubOrgSync });
    const plan = await licenseService.getPlan(orgPermission.org.id);
    if (!plan.has(PlanFeature.GithubOrgSync)) {
      throw new BadRequestError({
        message:
          "Failed to create github organization team sync due to plan restriction. Upgrade plan to create github organization sync."
      });
    }

    const existingConfig = await githubOrgSyncDAL.findOne({ orgId: orgPermission.org.id });
    if (existingConfig)
      throw new BadRequestError({
        message: `Organization ${orgPermission.org.id} already has GitHub Organization sync config.`
      });

    await githubClient.assertOrganizationReadable({
      accessToken: githubOrgAccessToken,
      organizationName: githubOrgName
    });

    const { encryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: orgPermission.org.id
    });

    const config = await githubOrgSyncDAL.create({
      orgId: orgPermission.org.id,
      githubOrgName,
      isActive,
      encryptedGithubOrgAccessToken: githubOrgAccessToken
        ? encryptor({ plainText: Buffer.from(githubOrgAccessToken) }).cipherTextBlob
        : null
    });

    return config;
  };

  const updateGithubOrgSync = async ({
    githubOrgName,
    orgPermission,
    githubOrgAccessToken,
    isActive
  }: TUpdateGithubOrgSyncDTO) => {
    const permission = await orgPermissionService.getOrgPermission({
      actor: orgPermission,
      scope: OrganizationActionScope.ParentOrganization
    });

    permission.assert({ action: OrgPermissionActions.Edit, subject: OrgPermissionSubjects.GithubOrgSync });
    const plan = await licenseService.getPlan(orgPermission.org.id);
    if (!plan.has(PlanFeature.GithubOrgSync)) {
      throw new BadRequestError({
        message:
          "Failed to update github organization team sync due to plan restriction. Upgrade plan to update github organization sync."
      });
    }

    const existingConfig = await githubOrgSyncDAL.findOne({ orgId: orgPermission.org.id });
    if (!existingConfig)
      throw new BadRequestError({
        message: `Organization ${orgPermission.org.id} GitHub organization sync config missing.`
      });

    const { encryptor, decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: orgPermission.org.id
    });
    const newData = {
      githubOrgName: githubOrgName || existingConfig.githubOrgName,
      githubOrgAccessToken:
        githubOrgAccessToken ||
        (existingConfig.encryptedGithubOrgAccessToken
          ? decryptor({ cipherTextBlob: existingConfig.encryptedGithubOrgAccessToken }).toString()
          : null)
    };

    if (githubOrgName || githubOrgAccessToken) {
      await githubClient.assertOrganizationReadable({
        accessToken: newData.githubOrgAccessToken,
        organizationName: newData.githubOrgName
      });
    }

    const config = await githubOrgSyncDAL.updateById(existingConfig.id, {
      orgId: orgPermission.org.id,
      githubOrgName: newData.githubOrgName,
      isActive,
      encryptedGithubOrgAccessToken: newData.githubOrgAccessToken
        ? encryptor({ plainText: Buffer.from(newData.githubOrgAccessToken) }).cipherTextBlob
        : null
    });

    return config;
  };

  const deleteGithubOrgSync = async ({ orgPermission }: TDeleteGithubOrgSyncDTO) => {
    const permission = await orgPermissionService.getOrgPermission({
      actor: orgPermission,
      scope: OrganizationActionScope.ParentOrganization
    });

    permission.assert({ action: OrgPermissionActions.Delete, subject: OrgPermissionSubjects.GithubOrgSync });

    const plan = await licenseService.getPlan(orgPermission.org.id);
    if (!plan.has(PlanFeature.GithubOrgSync)) {
      throw new BadRequestError({
        message:
          "Failed to delete github organization team sync due to plan restriction. Upgrade plan to delete github organization sync."
      });
    }

    const existingConfig = await githubOrgSyncDAL.findOne({ orgId: orgPermission.org.id });
    if (!existingConfig)
      throw new BadRequestError({
        message: `Organization ${orgPermission.org.id} GitHub organization sync config missing.`
      });

    const config = await githubOrgSyncDAL.deleteById(existingConfig.id);

    return config;
  };

  const getGithubOrgSync = async ({ orgPermission }: TDeleteGithubOrgSyncDTO) => {
    const permission = await orgPermissionService.getOrgPermission({
      actor: orgPermission,
      scope: OrganizationActionScope.ParentOrganization
    });

    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.GithubOrgSync });

    const existingConfig = await githubOrgSyncDAL.findOne({ orgId: orgPermission.org.id });
    if (!existingConfig)
      throw new NotFoundError({
        message: `Organization ${orgPermission.org.id} GitHub organization sync config missing.`
      });

    return existingConfig;
  };

  const syncUserGroups = async ({
    orgId,
    userId,
    username: infisicalUsername,
    accessToken,
    auditLogInfo
  }: TSyncUserGroupsDTO) => {
    const config = await githubOrgSyncDAL.findOne({ orgId });
    if (!config || !config?.isActive) return;

    const infisicalUserGroups = await userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg(userId, orgId);
    const infisicalUserGroupSet = new Set(infisicalUserGroups.map((el) => el.groupName));

    const { teams } = await githubClient.listUserTeams({ accessToken, organizationName: config.githubOrgName });
    const githubUserTeamsByName = mapGithubTeamsByName(teams);
    const githubUserTeams = [...githubUserTeamsByName.keys()];
    const githubUserTeamSet = new Set(githubUserTeams);
    const githubUserTeamOnInfisical = await groupDAL.find({ orgId, $in: { name: githubUserTeams } });
    const githubUserTeamOnInfisicalGroupByName = groupBy(githubUserTeamOnInfisical, (i) => i.name);

    const newTeams = githubUserTeams.filter(
      (el) => !infisicalUserGroupSet.has(el) && !Object.hasOwn(githubUserTeamOnInfisicalGroupByName, el)
    );
    const updateTeams = githubUserTeams.filter(
      (el) => !infisicalUserGroupSet.has(el) && Object.hasOwn(githubUserTeamOnInfisicalGroupByName, el)
    );
    const removeFromTeams = infisicalUserGroups.filter((el) => !githubUserTeamSet.has(el.groupName));

    if (newTeams.length || updateTeams.length || removeFromTeams.length) {
      if (newTeams.length) {
        const newGroups = await groupDAL.transaction(async (tx) => {
          const insertedGroups = await groupDAL.insertMany(
            newTeams.map((newGroupName) => ({
              name: newGroupName,
              slug: newGroupName,
              orgId
            })),
            tx
          );
          const memberships = await membershipGroupDAL.insertMany(
            insertedGroups.map((el) => ({
              actorGroupId: el.id,
              scope: AccessScope.Organization,
              scopeOrgId: orgId
            })),
            tx
          );

          await membershipRoleDAL.insertMany(
            memberships.map((el) => ({
              membershipId: el.id,
              role: OrgMembershipRole.Member
            })),
            tx
          );

          await orgDAL.lockActorsForOrgAccess({ orgId, actorIds: [userId] }, tx);
          await userGroupMembershipDAL.insertMany(
            insertedGroups.map((el) => ({
              groupId: el.id,
              userId
            })),
            tx
          );

          return insertedGroups;
        });

        await createGithubOrgSyncAuditLogs({
          auditLogService,
          auditLogInfo,
          orgId,
          githubOrgName: config.githubOrgName,
          syncTrigger: "login",
          changes: newGroups.map((group) => ({
            action: "add",
            groupId: group.id,
            groupName: group.name,
            userId,
            username: infisicalUsername
          }))
        });
      }

      if (updateTeams.length) {
        const groupsToUpdate = updateTeams.map((teamName) => githubUserTeamOnInfisicalGroupByName[teamName][0]);
        await groupDAL.transaction(async (tx) => {
          await orgDAL.lockActorsForOrgAccess({ orgId, actorIds: [userId] }, tx);
          await userGroupMembershipDAL.insertMany(
            groupsToUpdate.map((group) => ({
              groupId: group.id,
              userId
            })),
            tx
          );
        });

        await createGithubOrgSyncAuditLogs({
          auditLogService,
          auditLogInfo,
          orgId,
          githubOrgName: config.githubOrgName,
          syncTrigger: "login",
          changes: groupsToUpdate.map((group) => ({
            action: "add",
            groupId: group.id,
            groupName: group.name,
            userId,
            username: infisicalUsername
          }))
        });
      }

      if (removeFromTeams.length) {
        const sendPamCancellations = await groupDAL.transaction(async (tx) => {
          await userGroupMembershipDAL.delete(
            { userId, $in: { groupId: removeFromTeams.map((el) => el.groupId) } },
            tx
          );
          await clearPersonalValuesForGroupExit(
            { groupIds: removeFromTeams.map((el) => el.groupId), userIds: [userId] },
            tx
          );

          await alertChannelRecipientDAL.pruneOutOfScopeRecipients({ userIds: [userId] }, tx);

          for await (const { groupId } of removeFromTeams) {
            await emitGroupMembershipRemoved(
              eventEmitter,
              {
                groupId,
                orgIds: await groupDAL.findGroupOrgIds(groupId, tx),
                actors: toOrgMembershipActors({ userIds: [userId] })
              },
              tx
            );
          }

          return terminatePamSessionsLosingGroupAccess({ userIds: [userId], ...pamSessionDeps, tx });
        });
        sendPamCancellations();

        await createGithubOrgSyncAuditLogs({
          auditLogService,
          auditLogInfo,
          orgId,
          githubOrgName: config.githubOrgName,
          syncTrigger: "login",
          changes: removeFromTeams.map((group) => ({
            action: "remove",
            groupId: group.groupId,
            groupName: group.groupName,
            userId,
            username: infisicalUsername
          }))
        });
      }

      // Group membership changes cascade into the group-expanded project identity meters.
      usageMeteringService.emit(orgId, Meter.SecretIdentities);
      usageMeteringService.emit(orgId, Meter.PamIdentities);
    }
  };

  const validateGithubToken = async ({ orgPermission, githubOrgAccessToken }: TValidateGithubTokenDTO) => {
    const permission = await orgPermissionService.getOrgPermission({
      actor: orgPermission,
      scope: OrganizationActionScope.ParentOrganization
    });

    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.GithubOrgSync });

    const plan = await licenseService.getPlan(orgPermission.org.id);
    if (!plan.has(PlanFeature.GithubOrgSync)) {
      throw new BadRequestError({
        message:
          "Failed to validate GitHub token due to plan restriction. Upgrade plan to use GitHub organization sync."
      });
    }

    const config = await githubOrgSyncDAL.findOne({ orgId: orgPermission.org.id });
    if (!config) {
      throw new BadRequestError({ message: "GitHub organization sync is not configured" });
    }

    const organizationInfo = await githubClient.validateToken({
      accessToken: githubOrgAccessToken,
      organizationName: config.githubOrgName
    });

    return { valid: true, organizationInfo };
  };

  const syncAllTeams = async ({ orgPermission, auditLogInfo }: TSyncAllTeamsDTO): Promise<TSyncResult> => {
    const permission = await orgPermissionService.getOrgPermission({
      actor: orgPermission,
      scope: OrganizationActionScope.ParentOrganization
    });

    permission.assert({ action: OrgPermissionActions.Edit, subject: OrgPermissionSubjects.GithubOrgSyncManual });

    const plan = await licenseService.getPlan(orgPermission.org.id);
    if (!plan.has(PlanFeature.GithubOrgSync)) {
      throw new BadRequestError({
        message:
          "Failed to sync all GitHub teams due to plan restriction. Upgrade plan to use GitHub organization sync."
      });
    }

    const config = await githubOrgSyncDAL.findOne({ orgId: orgPermission.org.id });
    if (!config || !config?.isActive) {
      throw new BadRequestError({ message: "GitHub organization sync is not configured or not active" });
    }

    const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: orgPermission.org.id
    });

    if (!config.encryptedGithubOrgAccessToken) {
      throw new BadRequestError({
        message: "GitHub organization access token is required. Please set a token first."
      });
    }

    const orgAccessToken = decryptor({ cipherTextBlob: config.encryptedGithubOrgAccessToken }).toString();

    await githubClient.assertStoredTokenUsable({ accessToken: orgAccessToken, organizationName: config.githubOrgName });

    const allMembers = await orgMembershipDAL.findOrgMembershipsWithUsersByOrgId(orgPermission.org.id);
    const activeMembers = allMembers.filter(
      (member) => member.status === "accepted" && member.isActive
    ) as OrgMembershipWithUser[];

    const activeMembersById = new Map(activeMembers.map((member) => [member.id, member]));
    const activeUserIds = new Set(activeMembers.flatMap((member) => (member.user ? [member.user.id] : [])));
    const githubAliases = activeUserIds.size
      ? await userAliasDAL.find({
          aliasType: UserAliasType.GITHUB,
          isEmailVerified: true,
          $in: { userId: [...activeUserIds] }
        })
      : [];
    const matchGithubMember = buildGithubMemberMatcher(githubAliases, activeUserIds);
    const linkedActiveUserIds = new Set(githubAliases.map((alias) => alias.userId));
    const activeUsers = activeMembers.flatMap((member) => (member.user ? [member.user] : []));
    const activeUsersById = new Map(activeUsers.map((user) => [user.id, user]));

    const startTime = Date.now();
    const syncErrors: string[] = [];
    const unmatchedGithubUsers = new Set<string>();

    const githubTeams = await githubClient.listTeams({
      accessToken: orgAccessToken,
      organizationName: config.githubOrgName
    });

    const githubTeamsByName = mapGithubTeamsByName(githubTeams);
    const githubTeamMembersByName = new Map([...githubTeamsByName].map(([teamName, team]) => [teamName, team.members]));

    const allGithubTeamNames = Array.from(githubTeamMembersByName.keys());

    const existingTeamsOnInfisical = await groupDAL.find({
      orgId: orgPermission.org.id,
      $in: { name: allGithubTeamNames }
    });
    const existingTeamsMap = groupBy(existingTeamsOnInfisical, (i) => i.name);

    if (existingTeamsOnInfisical.length) {
      const existingGroupMemberships = await userGroupMembershipDAL.find({
        $in: { groupId: existingTeamsOnInfisical.map((team) => team.id) }
      });
      assertGithubGroupMembersLinked({
        currentUserIds: new Set(
          existingGroupMemberships.map((membership) => membership.userId).filter((userId) => activeUserIds.has(userId))
        ),
        linkedUserIds: linkedActiveUserIds,
        activeUsers,
        noChangesApplied: true
      });
    }

    const teamsToCreate = allGithubTeamNames.filter((teamName) => !(teamName in existingTeamsMap));
    const createdTeams = new Set<string>();
    const updatedTeams = new Set<string>();
    let totalRemovedMemberships = 0;

    if (teamsToCreate.length > 0) {
      await groupDAL.transaction(async (tx) => {
        const newGroups = await groupDAL.insertMany(
          teamsToCreate.map((teamName) => ({
            name: teamName,
            slug: teamName,
            orgId: orgPermission.org.id
          })),
          tx
        );

        const memberships = await membershipGroupDAL.insertMany(
          newGroups.map((el) => ({
            actorGroupId: el.id,
            scope: AccessScope.Organization,
            scopeOrgId: orgPermission.org.id
          })),
          tx
        );

        await membershipRoleDAL.insertMany(
          memberships.map((el) => ({
            membershipId: el.id,
            role: OrgMembershipRole.Member
          })),
          tx
        );

        newGroups.forEach((group) => {
          if (!existingTeamsMap[group.name]) {
            existingTeamsMap[group.name] = [];
          }
          existingTeamsMap[group.name].push(group);
          createdTeams.add(group.name);
        });
      });
    }

    const allTeams = [...Object.values(existingTeamsMap).flat()];

    const expectedUserIdsByTeamId = new Map<string, Set<string>>();
    for (const team of allTeams) {
      const teamName = team.name.toLowerCase();
      const expectedUserIds = new Set<string>();
      (githubTeamMembersByName.get(teamName) ?? []).forEach((githubMember) => {
        const userId = matchGithubMember(githubMember);

        if (userId) {
          expectedUserIds.add(userId);
          logger.info(
            { githubLogin: githubMember.login, githubUserId: githubMember.databaseId, userId },
            "Matched GitHub team member through a verified GitHub login"
          );
        } else {
          unmatchedGithubUsers.add(githubMember.login);
        }
      });
      expectedUserIdsByTeamId.set(team.id, expectedUserIds);
    }

    const syncTeamMembers = async (team: (typeof allTeams)[number], phase: "add" | "remove") => {
      const teamName = team.name.toLowerCase();
      const expectedUserIds = expectedUserIdsByTeamId.get(team.id) ?? new Set<string>();

      const resolveMembershipChanges = (currentMemberships: GroupMembership[]) => {
        const currentUserIds = new Set<string>();
        currentMemberships.forEach((membership) => {
          const activeMember = activeMembersById.get(membership.orgMembershipId);
          if (activeMember?.user?.id) {
            currentUserIds.add(activeMember.user.id);
          }
        });
        assertGithubGroupMembersLinked({
          currentUserIds,
          linkedUserIds: linkedActiveUserIds,
          activeUsers
        });

        return {
          usersToAdd: Array.from(expectedUserIds).filter((userId) => !currentUserIds.has(userId)),
          membershipsToRemove: currentMemberships.filter((membership) => {
            const userId = activeMembersById.get(membership.orgMembershipId)?.user?.id;
            return Boolean(userId && !expectedUserIds.has(userId));
          })
        };
      };

      const currentMemberships = (await userGroupMembershipDAL.findGroupMembershipsByGroupIdInOrg(
        team.id,
        orgPermission.org.id
      )) as GroupMembership[];
      const pendingChanges = resolveMembershipChanges(currentMemberships);
      const hasPendingChanges =
        phase === "add" ? pendingChanges.usersToAdd.length > 0 : pendingChanges.membershipsToRemove.length > 0;
      if (hasPendingChanges) {
        const membershipChanges = await groupDAL.transaction(async (tx) => {
          const latestMemberships = (await userGroupMembershipDAL.findGroupMembershipsByGroupIdInOrg(
            team.id,
            orgPermission.org.id,
            tx
          )) as GroupMembership[];
          const latestChanges = resolveMembershipChanges(latestMemberships);
          const usersToAdd = phase === "add" ? latestChanges.usersToAdd : [];
          const membershipsToRemove = phase === "remove" ? latestChanges.membershipsToRemove : [];

          if (usersToAdd.length > 0) {
            await orgDAL.lockActorsForOrgAccess({ orgId: orgPermission.org.id, actorIds: usersToAdd }, tx);
            await userGroupMembershipDAL.insertMany(
              usersToAdd.map((userId) => ({
                userId,
                groupId: team.id
              })),
              tx
            );
            updatedTeams.add(teamName);
          }

          if (membershipsToRemove.length > 0) {
            await userGroupMembershipDAL.delete(
              {
                $in: {
                  id: membershipsToRemove.map((m) => m.id)
                }
              },
              tx
            );

            const removedUserIds = membershipsToRemove
              .map((membership) => activeMembersById.get(membership.orgMembershipId)?.user?.id)
              .filter(Boolean) as string[];
            await clearPersonalValuesForGroupExit({ groupIds: [team.id], userIds: removedUserIds }, tx);
            await alertChannelRecipientDAL.pruneOutOfScopeRecipients({ userIds: removedUserIds }, tx);
            await emitGroupMembershipRemoved(
              eventEmitter,
              {
                groupId: team.id,
                orgIds: await groupDAL.findGroupOrgIds(team.id, tx),
                actors: toOrgMembershipActors({ userIds: removedUserIds })
              },
              tx
            );

            updatedTeams.add(teamName);
          }

          const removedUserIds = membershipsToRemove
            .map((membership) => activeMembersById.get(membership.orgMembershipId)?.user?.id)
            .filter(Boolean) as string[];

          return {
            usersToAdd,
            removedUserIds,
            removedMembershipCount: membershipsToRemove.length,
            sendPamCancellations: await terminatePamSessionsLosingGroupAccess({
              userIds: removedUserIds,
              actorId: orgPermission.principal.id,
              ...pamSessionDeps,
              tx
            })
          };
        });
        membershipChanges.sendPamCancellations();
        totalRemovedMemberships += membershipChanges.removedMembershipCount;

        await createGithubOrgSyncAuditLogs({
          auditLogService,
          auditLogInfo,
          orgId: orgPermission.org.id,
          githubOrgName: config.githubOrgName,
          syncTrigger: "manual",
          changes: [
            ...membershipChanges.usersToAdd.flatMap((userId) => {
              const user = activeUsersById.get(userId);
              return user
                ? [
                    {
                      action: "add" as const,
                      groupId: team.id,
                      groupName: team.name,
                      userId,
                      username: user.username ?? user.email
                    }
                  ]
                : [];
            }),
            ...membershipChanges.removedUserIds.flatMap((userId) => {
              const user = activeUsersById.get(userId);
              return user
                ? [
                    {
                      action: "remove" as const,
                      groupId: team.id,
                      groupName: team.name,
                      userId,
                      username: user.username ?? user.email
                    }
                  ]
                : [];
            })
          ]
        });
      }
    };

    for (const team of allTeams) {
      await syncTeamMembers(team, "add");
    }
    for (const team of allTeams) {
      await syncTeamMembers(team, "remove");
    }

    if (createdTeams.size || updatedTeams.size) {
      // Team membership changes cascade into the group-expanded project identity meters.
      usageMeteringService.emit(orgPermission.org.id, Meter.SecretIdentities);
      usageMeteringService.emit(orgPermission.org.id, Meter.PamIdentities);
    }

    if (unmatchedGithubUsers.size) {
      const unmatchedLogins = [...unmatchedGithubUsers].sort();
      const reportLimit = 10;
      const listedLogins = unmatchedLogins.slice(0, reportLimit);
      const remainingCount = unmatchedLogins.length - listedLogins.length;
      const remainingMessage = remainingCount > 0 ? ` and ${remainingCount} more` : "";
      syncErrors.push(
        `Skipped ${unmatchedLogins.length} GitHub team member${unmatchedLogins.length === 1 ? "" : "s"} without a verified Infisical GitHub link (${listedLogins.join(", ")}${remainingMessage}). Ask them to sign in with GitHub, then run the sync again.`
      );
      logger.info(
        { orgId: orgPermission.org.id, count: unmatchedGithubUsers.size },
        "GitHub org sync skipped team members without a verified GitHub login"
      );
    }

    const syncDuration = Date.now() - startTime;

    logger.info(
      {
        orgId: orgPermission.org.id,
        createdTeams: createdTeams.size,
        syncDuration
      },
      "GitHub team sync completed"
    );

    return {
      totalUsers: activeMembers.length,
      errors: syncErrors,
      createdTeams: Array.from(createdTeams),
      updatedTeams: Array.from(updatedTeams),
      removedMemberships: totalRemovedMemberships,
      syncDuration
    };
  };

  return {
    createGithubOrgSync,
    updateGithubOrgSync,
    deleteGithubOrgSync,
    getGithubOrgSync,
    syncUserGroups,
    syncAllTeams,
    validateGithubToken
  };
};

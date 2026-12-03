/* eslint-disable no-await-in-loop */
import {
  AccessScope,
  OrganizationActionScope,
  OrgMembershipRole,
  OrgMembershipStatus,
  TGithubOrgSyncConfigs
} from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import {
  TGroupManagementService,
  TGroupMemberService,
  TGroupService,
  TMembershipService
} from "@app/domains/platform/access-control/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TFederatedAccountService, UserAliasType } from "@app/domains/platform/user-accounts/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";

import { GithubOrgSyncConfig } from "../../models/github-org-sync-config";
import {
  assertGithubGroupMembersLinked,
  buildGithubMemberMatcher,
  describeUnmatchedGithubMembers,
  mapGithubTeamsByName,
  TGithubTeamMembershipChange
} from "../../models/github-team-sync";
import {
  TGithubClient,
  TGithubOrgSyncConfigStore,
  TUserFederationEeStores,
  TUserGroupMemberships
} from "../dependencies";
import { withGithubOrgSyncChanges } from "./sync-changes";

export type TGithubOrgSyncConfigInput = {
  githubOrgName: string;
  githubOrgAccessToken?: string;
  isActive: boolean;
};

// The membership changes a sync made, for the router to audit.
export type TGithubOrgSyncReport = { githubOrgName: string; changes: TGithubTeamMembershipChange[] };

export type TGithubTeamSyncResult = TGithubOrgSyncReport & {
  totalUsers: number;
  errors: string[];
  createdTeams: string[];
  updatedTeams: string[];
  removedMemberships: number;
  syncDuration: number;
};

export type TSyncUserGroupsInput = { orgId: string; userId: string; username: string; accessToken: string };

type TSyncedGroup = { id: string; name: string; slug: string };

export type TGithubOrgSyncService = {
  getConfig(actor: TActorContext): Promise<TGithubOrgSyncConfigs>;
  // Checks the token (or, without one, what GitHub shows anyone) can read the organization before saving.
  createConfig(input: { actor: TActorContext } & TGithubOrgSyncConfigInput): Promise<TGithubOrgSyncConfigs>;
  // An empty name or token keeps the stored one. A new name or token is checked against GitHub before saving.
  updateConfig(input: { actor: TActorContext } & Partial<TGithubOrgSyncConfigInput>): Promise<TGithubOrgSyncConfigs>;
  deleteConfig(actor: TActorContext): Promise<TGithubOrgSyncConfigs>;
  // After a GitHub sign-in into the org: puts the user in a group for each of their teams (creating the groups the org
  // lacks) and takes them out of the groups named after no team of theirs. Null when the org syncs nothing. A failure
  // carries the changes already made (githubOrgSyncChangesOf).
  syncUserGroups(input: TSyncUserGroupsInput): Promise<TGithubOrgSyncReport | null>;
  // Makes each team's group hold exactly the team's members who signed in with GitHub, with the org's token. Adds run
  // for every team before any removal. A failure carries the changes already made.
  syncAllTeams(actor: TActorContext): Promise<TGithubTeamSyncResult>;
};

// An update or delete writes from what it read, and a sync changes members from what it read, so those read the
// primary, not a replica that may lag the last write.
const PRIMARY = { readFrom: ReadFrom.Primary };

const configMissing = (orgId: string) => `Organization ${orgId} GitHub organization sync config missing.`;

const memberChange = (
  action: TGithubTeamMembershipChange["action"],
  group: TSyncedGroup,
  user: { userId: string; username: string }
): TGithubTeamMembershipChange => ({ action, groupId: group.id, groupName: group.name, ...user });

export class GithubOrgSyncService implements TGithubOrgSyncService {
  constructor(
    private readonly githubOrgSyncConfigStore: TGithubOrgSyncConfigStore,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">,
    private readonly githubClient: TGithubClient,
    private readonly transactionRunner: TTransactionRunner<TUserFederationEeStores>,
    private readonly groupManagementService: Pick<TGroupManagementService, "listOrgGroups" | "createGroup">,
    private readonly groupService: Pick<TGroupService, "findUserGroupsInOrg">,
    private readonly groupMemberService: Pick<TGroupMemberService, "findMembers">,
    private readonly membershipService: Pick<TMembershipService, "listMembers">,
    private readonly federatedAccountService: Pick<TFederatedAccountService, "listLinkedAccounts">,
    private readonly userGroupMemberships: TUserGroupMemberships
  ) {}

  async getConfig(actor: TActorContext): Promise<TGithubOrgSyncConfigs> {
    const orgId = actor.org.id;
    await this.assertAllowed(actor, OrgPermissionActions.Read);

    const config = await this.githubOrgSyncConfigStore.findByOrgId(orgId);
    if (!config) throw new EntityNotFoundError({ message: configMissing(orgId) });
    return config.toJSON();
  }

  async createConfig({
    actor,
    githubOrgName,
    githubOrgAccessToken,
    isActive
  }: { actor: TActorContext } & TGithubOrgSyncConfigInput): Promise<TGithubOrgSyncConfigs> {
    const orgId = actor.org.id;
    await this.assertAllowed(actor, OrgPermissionActions.Create);
    await this.assertInPlan(
      orgId,
      "Failed to create github organization team sync due to plan restriction. Upgrade plan to create github organization sync."
    );

    if (await this.githubOrgSyncConfigStore.findByOrgId(orgId, PRIMARY)) {
      throw new RuleViolationError({ message: `Organization ${orgId} already has GitHub Organization sync config.` });
    }
    await this.githubClient.assertOrganizationReadable({
      accessToken: githubOrgAccessToken,
      organizationName: githubOrgName
    });

    const config = await this.githubOrgSyncConfigStore.insert(
      GithubOrgSyncConfig.create({
        orgId,
        githubOrgName,
        isActive,
        encryptedGithubOrgAccessToken: githubOrgAccessToken ? await this.encrypt(orgId, githubOrgAccessToken) : null
      })
    );
    return config.toJSON();
  }

  async updateConfig({
    actor,
    githubOrgName,
    githubOrgAccessToken,
    isActive
  }: { actor: TActorContext } & Partial<TGithubOrgSyncConfigInput>): Promise<TGithubOrgSyncConfigs> {
    const orgId = actor.org.id;
    await this.assertAllowed(actor, OrgPermissionActions.Edit);
    await this.assertInPlan(
      orgId,
      "Failed to update github organization team sync due to plan restriction. Upgrade plan to update github organization sync."
    );

    const config = await this.githubOrgSyncConfigStore.findByOrgId(orgId, PRIMARY);
    if (!config) throw new RuleViolationError({ message: configMissing(orgId) });

    const { mustVerifyAccess } = config.reconfigure({
      githubOrgName,
      isActive,
      encryptedGithubOrgAccessToken: githubOrgAccessToken ? await this.encrypt(orgId, githubOrgAccessToken) : null
    });
    if (mustVerifyAccess) {
      await this.githubClient.assertOrganizationReadable({
        accessToken: githubOrgAccessToken || (await this.decryptAccessToken(config)),
        organizationName: config.githubOrgName
      });
    }

    const saved = await this.githubOrgSyncConfigStore.saveConfiguration(config);
    if (!saved) throw new RuleViolationError({ message: configMissing(orgId) });
    return saved.toJSON();
  }

  async deleteConfig(actor: TActorContext): Promise<TGithubOrgSyncConfigs> {
    const orgId = actor.org.id;
    await this.assertAllowed(actor, OrgPermissionActions.Delete);
    await this.assertInPlan(
      orgId,
      "Failed to delete github organization team sync due to plan restriction. Upgrade plan to delete github organization sync."
    );

    const config = await this.githubOrgSyncConfigStore.findByOrgId(orgId, PRIMARY);
    if (!config) throw new RuleViolationError({ message: configMissing(orgId) });
    const deleted = await this.githubOrgSyncConfigStore.delete(config.id);
    if (!deleted) throw new RuleViolationError({ message: configMissing(orgId) });
    return deleted.toJSON();
  }

  async syncUserGroups({
    orgId,
    userId,
    username,
    accessToken
  }: TSyncUserGroupsInput): Promise<TGithubOrgSyncReport | null> {
    const config = await this.githubOrgSyncConfigStore.findByOrgId(orgId);
    if (!config?.isSyncEnabled) return null;
    const report: TGithubOrgSyncReport = { githubOrgName: config.githubOrgName, changes: [] };

    const userGroups = await this.groupService.findUserGroupsInOrg({ orgId, userId }, PRIMARY);
    const userGroupNames = new Set(userGroups.map((group) => group.name));

    const { teams } = await this.githubClient.listUserTeams({ accessToken, organizationName: config.githubOrgName });
    const teamNames = [...mapGithubTeamsByName(teams).keys()];
    const teamNameSet = new Set(teamNames);
    const orgGroupsByName = await this.findOrgGroupsByName(orgId, teamNames);

    const newTeams = teamNames.filter((name) => !userGroupNames.has(name) && !orgGroupsByName.has(name));
    const joinedGroups = teamNames.flatMap((name) => {
      const group = orgGroupsByName.get(name);
      return group && !userGroupNames.has(name) ? [group] : [];
    });
    const leftGroups = userGroups.filter((group) => !teamNameSet.has(group.name));
    if (!newTeams.length && !joinedGroups.length && !leftGroups.length) return report;

    const rootOrgId = await this.userGroupMemberships.resolveRootOrgId(orgId);
    const changeUser = async (action: TGithubTeamMembershipChange["action"], groups: TSyncedGroup[]) => {
      await this.transactionRunner.run(async ({ tx }) => {
        const memberships = this.userGroupMemberships.within(tx);
        for (const group of groups) {
          const change = {
            group: { id: group.id, orgId, rootOrgId, slug: group.slug },
            userIds: [userId],
            strict: false
          };
          await (action === "add" ? memberships.addUsers(change) : memberships.removeUsers(change));
        }
      });
      report.changes.push(...groups.map((group) => memberChange(action, group, { userId, username })));
    };

    try {
      if (newTeams.length) await changeUser("add", await this.createTeamGroups(orgId, newTeams));
      if (joinedGroups.length) await changeUser("add", joinedGroups);
      if (leftGroups.length) await changeUser("remove", leftGroups);
    } catch (error) {
      throw withGithubOrgSyncChanges(error, report);
    }
    return report;
  }

  async syncAllTeams(actor: TActorContext): Promise<TGithubTeamSyncResult> {
    const orgId = actor.org.id;
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionActions.Edit, subject: OrgPermissionSubjects.GithubOrgSyncManual });
    await this.assertInPlan(
      orgId,
      "Failed to sync all GitHub teams due to plan restriction. Upgrade plan to use GitHub organization sync."
    );

    const config = await this.githubOrgSyncConfigStore.findByOrgId(orgId);
    if (!config?.isSyncEnabled) {
      throw new RuleViolationError({ message: "GitHub organization sync is not configured or not active" });
    }
    const orgAccessToken = await this.decryptAccessToken(config);
    if (!orgAccessToken) {
      throw new RuleViolationError({
        message: "GitHub organization access token is required. Please set a token first."
      });
    }
    const access = { accessToken: orgAccessToken, organizationName: config.githubOrgName };
    await this.githubClient.assertStoredTokenUsable(access);

    const activeMemberships = (
      await this.membershipService.listMembers(
        { scope: AccessScope.Organization, orgId },
        { actorType: ActorType.USER },
        PRIMARY
      )
    ).filter((membership) => membership.status === OrgMembershipStatus.Accepted && membership.isActive);
    const accounts = await this.federatedAccountService.listLinkedAccounts(
      { userIds: activeMemberships.map((membership) => membership.actor.id), aliasType: UserAliasType.GITHUB },
      PRIMARY
    );
    const activeUsers = accounts.map(({ user }) => user);
    const activeUsersById = new Map(activeUsers.map((user) => [user.id, user]));
    const activeActors = activeUsers.map((user) => Actor.user(user.id));
    const matchGithubMember = buildGithubMemberMatcher(
      accounts.flatMap(({ user, externalIds }) =>
        externalIds.map((externalId) => ({ externalId, userId: user.id, isEmailVerified: true }))
      ),
      new Set(activeUsersById.keys())
    );
    const linkedUserIds = new Set(accounts.filter(({ externalIds }) => externalIds.length).map(({ user }) => user.id));
    const currentMemberIds = async (groupId: string) =>
      new Set(
        (await this.groupMemberService.findMembers({ groupId, actors: activeActors }, PRIMARY)).map(
          (member) => member.actor.id
        )
      );

    const startTime = Date.now();
    const report: TGithubOrgSyncReport = { githubOrgName: config.githubOrgName, changes: [] };
    const unmatchedGithubUsers = new Set<string>();

    const teamMembersByName = new Map(
      [...mapGithubTeamsByName(await this.githubClient.listTeams(access))].map(([name, team]) => [name, team.members])
    );
    const teamNames = [...teamMembersByName.keys()];
    const groupsByName = await this.findOrgGroupsByName(orgId, teamNames);

    if (groupsByName.size) {
      const currentUserIds = new Set<string>();
      for (const group of groupsByName.values()) {
        (await currentMemberIds(group.id)).forEach((userId) => currentUserIds.add(userId));
      }
      assertGithubGroupMembersLinked({ currentUserIds, linkedUserIds, activeUsers, noChangesApplied: true });
    }

    const rootOrgId = await this.userGroupMemberships.resolveRootOrgId(orgId);
    const createdTeams = new Set<string>();
    const updatedTeams = new Set<string>();
    let removedMemberships = 0;

    try {
      const missingTeams = teamNames.filter((name) => !groupsByName.has(name));
      for (const group of await this.createTeamGroups(orgId, missingTeams)) {
        groupsByName.set(group.name, group);
        createdTeams.add(group.name);
      }
      const groups = [...groupsByName.values()];

      const expectedUserIdsByGroupId = new Map<string, Set<string>>();
      groups.forEach((group) => {
        const expectedUserIds = new Set<string>();
        (teamMembersByName.get(group.name.toLowerCase()) ?? []).forEach((githubMember) => {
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
        expectedUserIdsByGroupId.set(group.id, expectedUserIds);
      });

      const syncGroupMembers = async (group: TSyncedGroup, action: TGithubTeamMembershipChange["action"]) => {
        const expectedUserIds = expectedUserIdsByGroupId.get(group.id) ?? new Set<string>();
        const currentUserIds = await currentMemberIds(group.id);
        assertGithubGroupMembersLinked({ currentUserIds, linkedUserIds, activeUsers });

        const userIds =
          action === "add"
            ? [...expectedUserIds].filter((userId) => !currentUserIds.has(userId))
            : [...currentUserIds].filter((userId) => !expectedUserIds.has(userId));
        if (!userIds.length) return;

        await this.transactionRunner.run(async ({ tx }) => {
          const change = { group: { id: group.id, orgId, rootOrgId, slug: group.slug }, userIds, strict: false };
          const memberships = this.userGroupMemberships.within(tx);
          await (action === "add" ? memberships.addUsers(change) : memberships.removeUsers(change));
        });
        updatedTeams.add(group.name.toLowerCase());
        if (action === "remove") removedMemberships += userIds.length;
        userIds.forEach((userId) => {
          const user = activeUsersById.get(userId);
          if (user) {
            report.changes.push(memberChange(action, group, { userId, username: user.username ?? user.email ?? "" }));
          }
        });
      };

      for (const group of groups) await syncGroupMembers(group, "add");
      for (const group of groups) await syncGroupMembers(group, "remove");
    } catch (error) {
      throw withGithubOrgSyncChanges(error, report);
    }

    const errors: string[] = [];
    if (unmatchedGithubUsers.size) {
      errors.push(describeUnmatchedGithubMembers(unmatchedGithubUsers));
      logger.info(
        { orgId, count: unmatchedGithubUsers.size },
        "GitHub org sync skipped team members without a verified GitHub login"
      );
    }

    const syncDuration = Date.now() - startTime;
    logger.info({ orgId, createdTeams: createdTeams.size, syncDuration }, "GitHub team sync completed");

    return {
      ...report,
      totalUsers: activeUsers.length,
      errors,
      createdTeams: [...createdTeams],
      updatedTeams: [...updatedTeams],
      removedMemberships,
      syncDuration
    };
  }

  // The org's own groups named exactly after these teams.
  private async findOrgGroupsByName(orgId: string, names: string[]): Promise<Map<string, TSyncedGroup>> {
    const wanted = new Set(names);
    const groupsByName = new Map<string, TSyncedGroup>();
    if (!wanted.size) return groupsByName;
    (await this.groupManagementService.listOrgGroups(orgId, PRIMARY)).forEach((group) => {
      if (group.orgId === orgId && wanted.has(group.name) && !groupsByName.has(group.name)) {
        groupsByName.set(group.name, { id: group.id, name: group.name, slug: group.slug });
      }
    });
    return groupsByName;
  }

  // A group per team, named and slugged after it, holding the org's member role.
  private async createTeamGroups(orgId: string, names: string[]): Promise<TSyncedGroup[]> {
    const created: TSyncedGroup[] = [];
    for (const name of names) {
      const group = await this.groupManagementService.createGroup({
        orgId,
        name,
        slug: name,
        role: { slug: OrgMembershipRole.Member, customRoleId: null }
      });
      created.push({ id: group.id, name: group.name, slug: group.slug });
    }
    return created;
  }

  private async assertAllowed(actor: TActorContext, action: OrgPermissionActions): Promise<void> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId: actor.org.id,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action, subject: OrgPermissionSubjects.GithubOrgSync });
  }

  private async assertInPlan(orgId: string, message: string): Promise<void> {
    const plan = await this.licenseService.getPlan(orgId);
    if (!plan.has(PlanFeature.GithubOrgSync)) throw new RuleViolationError({ message });
  }

  private async encrypt(orgId: string, value: string): Promise<Buffer> {
    const { encryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });
    return encryptor({ plainText: Buffer.from(value) }).cipherTextBlob;
  }

  private async decryptAccessToken(config: GithubOrgSyncConfig): Promise<string | null> {
    const cipherTextBlob = config.encryptedAccessToken;
    if (!cipherTextBlob) return null;
    const { decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: config.orgId
    });
    return decryptor({ cipherTextBlob }).toString();
  }
}

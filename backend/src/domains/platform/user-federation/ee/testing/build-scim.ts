import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipStatus, TGroups } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import {
  Group,
  Membership,
  TGroupManagementService,
  TGroupMembersTransaction,
  TGroupMemberService,
  TMembershipScope,
  TMembershipService
} from "@app/domains/platform/access-control/ce/module";
import { TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { FakeOrgUserMembershipService } from "@app/domains/platform/organizations/ce/testing/fake-org-user-membership-service";
import {
  TFederatedAccountService,
  TResolveExternalAccountInput,
  TUserService,
  User,
  UserAliasType
} from "@app/domains/platform/user-accounts/ce/module";
import { SsoProvider } from "@app/lib/types";

import { ExternalGroupRoleMappings } from "../../ce/models/external-group-role-mappings";
import { FakeSsoMethodDirectory } from "../../ce/testing/fake-sso-method-directory";
import { TUserGroupChange, TUserGroupMemberships, TVerifiedEmailDomains } from "../services/dependencies";
import { ScimGroupService } from "../services/scim-groups/service";
import { ScimUserService } from "../services/scim-users/service";
import { buildUserFederationEe, SITE_URL, unused } from "./build-user-federation-ee";
import { TScimDirectoryMembership } from "./in-memory-scim-directory-store";

export const SCIM_ORG_ID = "4f1d2c7e-6f0a-4c39-9c9e-0d6b8f3a1e21";
export const SCIM_SUB_ORG_ID = "a2c4e6f8-1b3d-4e5f-8a7b-9c0d1e2f3a4b";

// The SCIM services over the in-memory directory, with doubles for the domains they read and write through (group
// management, group members, memberships, users, org membership and federated accounts) over the same directory state.
// The doubles log their reads with the directory's, a read through within() as one in the transaction. The org has SCIM on,
// SAML as its SSO method and example.com verified.
export const buildScim = () => {
  const federation = buildUserFederationEe();
  const directory = federation.scimDirectoryStore;
  const { organizationsService, licenseService } = federation;
  organizationsService.orgs.set(SCIM_ORG_ID, { slug: "acme", name: "Acme" });
  organizationsService.orgs.set(SCIM_SUB_ORG_ID, { rootOrgId: SCIM_ORG_ID });
  federation.orgSsoSettingsStore.addOrg(SCIM_ORG_ID, { scimEnabled: true });
  federation.orgSsoSettingsStore.addOrg(SCIM_SUB_ORG_ID, { scimEnabled: true });
  const ssoMethodDirectory = new FakeSsoMethodDirectory().setMethod(SCIM_ORG_ID, SsoProvider.Saml);
  licenseService.setPlan(SCIM_ORG_ID, { groups: true });
  licenseService.setPlan(SCIM_SUB_ORG_ID, { groups: true });

  const groupRoles = new Map<string, { slug: string; customRoleId: string | null }>();
  const assertNameFree = (orgId: string, name: string, groupId?: string) => {
    if (directory.state.groups.some((group) => group.orgId === orgId && group.name === name && group.id !== groupId)) {
      throw new RuleViolationError({
        message:
          "This name or slug is already in use by another group in your organization. Please choose a different one."
      });
    }
  };
  const read = (method: string, inTransaction: boolean, options?: TReadOptions) =>
    directory.recordRead({ method, inTransaction, readFrom: options?.readFrom });
  const ownGroups = ({ orgId, name, id }: { orgId: string; name?: string; id?: string }) =>
    directory.state.groups
      .filter((group) => group.orgId === orgId)
      .filter((group) => (name === undefined || group.name === name) && (id === undefined || group.id === id))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((group) => Group.restore(group));
  const groupManagementService: Pick<TGroupManagementService, "listOwnGroups" | "findOwnGroup" | "within"> = {
    listOwnGroups: async ({ offset, limit, ...query }) => {
      read("listOwnGroups", false);
      const matching = ownGroups(query);
      const start = offset > 0 ? offset : 0;
      return { groups: matching.slice(start, limit ? start + limit : undefined), totalCount: matching.length };
    },
    findOwnGroup: async ({ orgId, groupId }) => {
      read("findOwnGroup", false);
      return ownGroups({ orgId, id: groupId })[0] ?? null;
    },
    within: () => ({
      createGroup: async ({ orgId, name, slug, role }) => {
        assertNameFree(orgId, name);
        const group = Group.create({ orgId, name, slug });
        directory.state.groups.push(group.toJSON());
        groupRoles.set(group.id, role);
        return group;
      },
      renameGroup: async ({ groupId, name }) => {
        const group = directory.state.groups.find((row) => row.id === groupId);
        if (!group) throw new EntityNotFoundError({ message: `Failed to find group with ID ${groupId}` });
        assertNameFree(group.orgId, name, groupId);
        Object.assign(group, { name, updatedAt: new Date() });
        return Group.restore(group);
      },
      findOwnGroup: async ({ orgId, groupId }) => {
        read("findOwnGroup", true);
        return ownGroups({ orgId, id: groupId })[0] ?? null;
      },
      findOwnGroupByName: async ({ orgId, name }) => {
        read("findOwnGroupByName", true);
        return ownGroups({ orgId, name })[0] ?? null;
      }
    })
  };

  const groupMemberService: Pick<TGroupMemberService, "within"> = {
    within: () =>
      Object.assign(unused<TGroupMembersTransaction>(), {
        listUserIds: async (groupId: string) => {
          read("listUserIds", true);
          return directory.state.groupUsers.filter((row) => row.groupId === groupId).map((row) => row.userId);
        }
      })
  };

  const userService: Pick<TUserService, "listUsersByIds"> = {
    listUsersByIds: async (userIds, options) => {
      read("listUsersByIds", false, options);
      const now = new Date();
      return directory.state.users
        .filter((user) => userIds.includes(user.id) && !user.isGhost)
        .map((user) => User.restore({ ...user, createdAt: now, updatedAt: now }));
    }
  };

  // Every add and remove, with the flags it was made with.
  const groupChanges: { kind: "add" | "remove"; change: TUserGroupChange }[] = [];
  const findUsers = (userIds: string[]) => {
    const users = [...new Set(userIds)].map((userId) => directory.state.users.find((user) => user.id === userId));
    if (users.some((user) => !user)) throw new EntityNotFoundError({ message: "Members not found" });
    return users.map((user) => user!.id);
  };
  // SCIM changes groups only on its own transaction, through within().
  const userGroupMemberships: TUserGroupMemberships = Object.assign(unused<TUserGroupMemberships>(), {
    resolveRootOrgId: async (orgId: string) => organizationsService.resolveRootOrgId(orgId),
    within: () => ({
      addUsers: async (change: TUserGroupChange) => {
        groupChanges.push({ kind: "add", change });
        const added = findUsers(change.userIds).filter(
          (userId) =>
            !directory.state.groupUsers.some((row) => row.groupId === change.group.id && row.userId === userId)
        );
        added.forEach((userId) =>
          directory.state.groupUsers.push({ groupId: change.group.id, userId, isPending: false })
        );
        return added.map((id) => ({ id }));
      },
      removeUsers: async (change: TUserGroupChange) => {
        groupChanges.push({ kind: "remove", change });
        const ids = new Set(findUsers(change.userIds));
        const removed = directory.state.groupUsers.filter(
          (row) => row.groupId === change.group.id && ids.has(row.userId)
        );
        directory.state.groupUsers = directory.state.groupUsers.filter((row) => !removed.includes(row));
        return removed.map((row) => ({ id: row.userId }));
      }
    })
  });

  const toMembership = (row: TScimDirectoryMembership) =>
    Membership.restore({
      id: row.id,
      scope: AccessScope.Organization,
      scopeOrgId: row.orgId,
      actorUserId: row.userId,
      status: row.status,
      isActive: row.isActive,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      roles: []
    });
  const orgMemberships = (scope: TMembershipScope, matches: (row: TScimDirectoryMembership) => boolean) =>
    directory.state.memberships
      .filter((row) => row.orgId === scope.orgId && matches(row))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map(toMembership);
  const membershipService = {
    getMember: async (scope: TMembershipScope, actor: Actor, options?: TReadOptions) => {
      read("getMember", false, options);
      return orgMemberships(scope, (row) => row.userId === actor.id)[0] ?? null;
    },
    getMembersByActors: async (scope: TMembershipScope, actors: Actor[], options?: TReadOptions) => {
      read("getMembersByActors", false, options);
      const userIds = new Set(actors.map((actor) => actor.id));
      return orgMemberships(scope, (row) => userIds.has(row.userId));
    },
    within: () => ({
      findMembersByIds: async (scope: TMembershipScope, ids: string[]) => {
        read("findMembersByIds", true);
        return orgMemberships(scope, (row) => ids.includes(row.id));
      },
      changeMembership: async ({
        membershipId,
        roles
      }: {
        membershipId: string;
        roles?: { roles: { role: string }[]; customRoleIds: ReadonlyMap<string, string> };
      }) => {
        const membership = directory.state.memberships.find((row) => row.id === membershipId);
        if (!membership) throw new EntityNotFoundError({ message: `Membership with ID '${membershipId}' not found` });
        if (roles) {
          const [{ role }] = roles.roles;
          const customRoleId = roles.customRoleIds.get(role) ?? null;
          Object.assign(membership, { role: customRoleId ? "custom" : role, customRoleId });
        }
        return { wasActive: membership.isActive, membership };
      }
    })
  } as unknown as TMembershipService;

  // Every resolveExternalAccount input, in order. A test sets `failures.resolve` to have it throw.
  const resolutions: TResolveExternalAccountInput[] = [];
  const failures = { resolve: null as Error | null };
  const federatedAccountService: Pick<TFederatedAccountService, "findAlias" | "resolveExternalAccount"> = {
    findAlias: async ({ aliasType, externalId, orgId }) =>
      (directory.state.aliases.find(
        (alias) => alias.aliasType === aliasType && alias.externalId === externalId && alias.orgId === orgId
      ) ?? null) as never,
    resolveExternalAccount: async (input) => {
      resolutions.push(input);
      if (failures.resolve) throw failures.resolve;
      const { ref, email, firstName, lastName } = input;
      let alias = directory.state.aliases.find(
        (row) => row.aliasType === ref.aliasType && row.externalId === ref.externalId && row.orgId === ref.orgId
      );
      if ((alias?.id ?? null) !== input.expectedAliasId) {
        throw new StateConflictError({
          message: "Another sign-in for this account completed at the same time. Please try signing in again."
        });
      }
      let isNewUser = false;
      let user = alias
        ? directory.state.users.find((row) => row.id === alias!.userId)
        : directory.state.users.find((row) => row.username === email);
      if (!user) {
        user = {
          id: randomUUID(),
          username: email,
          email,
          firstName: firstName ?? null,
          lastName: lastName ?? null,
          isGhost: false
        };
        directory.state.users.push(user);
        isNewUser = true;
      }
      if (!alias) {
        alias = {
          id: randomUUID(),
          userId: user.id,
          orgId: ref.orgId!,
          aliasType: ref.aliasType,
          externalId: ref.externalId,
          createdAt: new Date()
        };
        directory.state.aliases.push(alias);
      }
      return { user: { ...user }, alias: { ...alias }, isNewUser, isStale: false, audits: [] } as never;
    }
  };

  // Every user add, in order, each adding the users that are not members yet to the directory.
  const orgUserMembershipService = new FakeOrgUserMembershipService();
  orgUserMembershipService.addUserMember = async (addition) => {
    orgUserMembershipService.added.push(addition);
    const addedUserIds: string[] = [];
    addition.users.forEach(({ userId }) => {
      if (directory.state.memberships.some((row) => row.orgId === addition.orgId && row.userId === userId)) return;
      const now = new Date();
      directory.state.memberships.push({
        id: randomUUID(),
        orgId: addition.orgId,
        userId,
        status: addition.status,
        isActive: addition.isActive ?? true,
        role: "member",
        customRoleId: null,
        createdAt: now,
        updatedAt: now
      });
      addedUserIds.push(userId);
    });
    return { addedUserIds };
  };

  // Domains verified per org, as `${orgId}:${domain}`.
  const ownedDomains = new Set([`${SCIM_ORG_ID}:example.com`]);
  const verifiedEmailDomains: Pick<TVerifiedEmailDomains, "isEmailDomainOwnedBy"> = {
    isEmailDomainOwnedBy: async ({ email, orgId }) =>
      ownedDomains.has(`${orgId}:${email.split("@")[1]?.toLowerCase().trim()}`)
  };
  const seatSyncs: string[] = [];
  const usageMeteringService = { syncSeats: async (orgId: string) => void seatSyncs.push(orgId) };

  const seedMember = ({
    orgId = SCIM_ORG_ID,
    email,
    firstName = "Ada",
    lastName = "Lovelace",
    externalId,
    aliasType = UserAliasType.SAML,
    status = OrgMembershipStatus.Accepted,
    isActive = true,
    isGhost = false
  }: {
    orgId?: string;
    email: string;
    firstName?: string | null;
    lastName?: string | null;
    externalId?: string;
    aliasType?: UserAliasType;
    status?: OrgMembershipStatus;
    isActive?: boolean;
    isGhost?: boolean;
  }) => {
    const user = { id: randomUUID(), username: email, email, firstName, lastName, isGhost };
    const now = new Date();
    const membership = {
      id: randomUUID(),
      orgId,
      userId: user.id,
      status,
      isActive,
      role: "member",
      customRoleId: null,
      createdAt: now,
      updatedAt: now
    };
    directory.state.users.push(user);
    directory.state.memberships.push(membership);
    if (externalId) {
      directory.state.aliases.push({ id: randomUUID(), userId: user.id, orgId, aliasType, externalId, createdAt: now });
    }
    return { user, membership };
  };

  const seedGroup = ({
    orgId = SCIM_ORG_ID,
    name,
    userIds = []
  }: {
    orgId?: string;
    name: string;
    userIds?: string[];
  }) => {
    const now = new Date();
    const group: TGroups = {
      id: randomUUID(),
      orgId,
      name,
      slug: `${name.toLowerCase()}-slug`,
      createdAt: now,
      updatedAt: now
    };
    directory.state.groups.push(group);
    userIds.forEach((userId) => directory.state.groupUsers.push({ groupId: group.id, userId, isPending: false }));
    return group;
  };

  const seedRoleMapping = async (
    orgId: string,
    mappings: { groupName: string; role: string; roleId: string | null }[]
  ) =>
    federation.externalGroupRoleMappingStore.replace({
      current: await federation.externalGroupRoleMappingStore.findByOrgId(orgId),
      next: ExternalGroupRoleMappings.create({ orgId, mappings })
    });

  // The org's SCIM events, oldest first.
  const events = async (orgId = SCIM_ORG_ID) =>
    (await federation.scimEventStore.listSince({ orgId, since: new Date(0), limit: 100, offset: 0 }))
      .reverse()
      .map((event) => ({ eventType: event.eventType, event: event.event }));

  const groupMemberUserIds = (groupId: string) =>
    directory.state.groupUsers.filter((row) => row.groupId === groupId).map((row) => row.userId);

  return {
    ...federation,
    directory,
    groupRoles,
    groupChanges,
    resolutions,
    admissions: orgUserMembershipService.added,
    failures,
    seatSyncs,
    seedMember,
    seedGroup,
    seedRoleMapping,
    events,
    groupMemberUserIds,
    ssoMethodDirectory,
    scimUserService: new ScimUserService(
      directory,
      federation.scimService,
      organizationsService,
      federation.orgSsoSettingsStore,
      ssoMethodDirectory,
      Object.assign(unused<TFederatedAccountService>(), federatedAccountService),
      orgUserMembershipService,
      membershipService,
      verifiedEmailDomains,
      Object.assign(unused<TUsageMeteringService>(), usageMeteringService),
      federation.mailer,
      { siteUrl: SITE_URL }
    ),
    scimGroupService: new ScimGroupService(
      directory,
      federation.transactionRunner,
      federation.scimService,
      licenseService,
      organizationsService,
      federation.orgSsoSettingsStore,
      Object.assign(unused<TGroupManagementService>(), groupManagementService),
      userGroupMemberships,
      membershipService,
      Object.assign(unused<TGroupMemberService>(), groupMemberService),
      Object.assign(unused<TUserService>(), userService)
    )
  };
};

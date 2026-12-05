import { randomUUID } from "node:crypto";

import { OrgMembershipStatus, TGroups } from "@app/db/schemas";
import { EntityNotFoundError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { TGroupManagementService, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { FakeOrgMembershipService } from "@app/domains/platform/organizations/ce/testing/fake-org-membership-service";
import {
  TFederatedAccountService,
  TResolveExternalAccountInput,
  UserAliasType
} from "@app/domains/platform/user-accounts/ce/module";

import { ExternalGroupRoleMappings } from "../../ce/models/external-group-role-mappings";
import { TUserGroupChange, TUserGroupMemberships, TVerifiedEmailDomains } from "../services/dependencies";
import { ScimGroupService } from "../services/scim-groups/service";
import { ScimUserService } from "../services/scim-users/service";
import { buildUserFederationEe, SITE_URL, unused } from "./build-user-federation-ee";

export const SCIM_ORG_ID = "4f1d2c7e-6f0a-4c39-9c9e-0d6b8f3a1e21";
export const SCIM_SUB_ORG_ID = "a2c4e6f8-1b3d-4e5f-8a7b-9c0d1e2f3a4b";

// The SCIM services over the in-memory directory, with doubles for the domains they write through (group management,
// group membership, org membership and federated accounts) that write the same directory state. The org has SCIM on,
// SAML as its SSO method and example.com verified.
export const buildScim = () => {
  const federation = buildUserFederationEe();
  const directory = federation.scimDirectoryStore;
  const { organizationsService, licenseService } = federation;
  organizationsService.orgRows.set(SCIM_ORG_ID, {
    scimEnabled: true,
    orgAuthMethod: "saml",
    slug: "acme",
    name: "Acme"
  });
  organizationsService.orgRows.set(SCIM_SUB_ORG_ID, { scimEnabled: true, rootOrgId: SCIM_ORG_ID });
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
  const groupManagementService: Pick<TGroupManagementService, "within"> = {
    within: () => ({
      createGroup: async ({ orgId, name, slug, role }) => {
        assertNameFree(orgId, name);
        const now = new Date();
        const group: TGroups = { id: randomUUID(), orgId, name, slug, createdAt: now, updatedAt: now };
        directory.state.groups.push(group);
        groupRoles.set(group.id, role);
        return { ...group };
      },
      renameGroup: async ({ groupId, name }) => {
        const group = directory.state.groups.find((row) => row.id === groupId);
        if (!group) throw new EntityNotFoundError({ message: `Failed to find group with ID ${groupId}` });
        assertNameFree(group.orgId, name, groupId);
        Object.assign(group, { name, updatedAt: new Date() });
        return { ...group };
      },
      findOwnGroup: async ({ orgId, groupId }) => directory.findGroup({ orgId, groupId }),
      findOwnGroupByName: async ({ orgId, name }) => directory.findGroupByName({ orgId, name })
    })
  };

  // Every add and remove, with the flags it was made with.
  const groupChanges: { kind: "add" | "remove"; change: TUserGroupChange }[] = [];
  const findUsers = (userIds: string[]) => {
    const users = [...new Set(userIds)].map((userId) => directory.state.users.find((user) => user.id === userId));
    if (users.some((user) => !user)) throw new EntityNotFoundError({ message: "Members not found" });
    return users.map((user) => user!.id);
  };
  const userGroupMemberships: TUserGroupMemberships = {
    resolveRootOrgId: async (orgId) => organizationsService.resolveRootOrgId(orgId),
    within: () => ({
      addUsers: async (change) => {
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
      removeUsers: async (change) => {
        groupChanges.push({ kind: "remove", change });
        const ids = new Set(findUsers(change.userIds));
        const removed = directory.state.groupUsers.filter(
          (row) => row.groupId === change.group.id && ids.has(row.userId)
        );
        directory.state.groupUsers = directory.state.groupUsers.filter((row) => !removed.includes(row));
        return removed.map((row) => ({ id: row.userId }));
      }
    })
  };

  const membershipService = {
    within: () => ({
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
  const orgMembershipService = new FakeOrgMembershipService();
  orgMembershipService.addUserMember = async (addition) => {
    orgMembershipService.added.push(addition);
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
    admissions: orgMembershipService.added,
    failures,
    ownedDomains,
    seatSyncs,
    seedMember,
    seedGroup,
    seedRoleMapping,
    events,
    groupMemberUserIds,
    scimUserService: new ScimUserService(
      directory,
      federation.scimService,
      organizationsService,
      Object.assign(unused<TFederatedAccountService>(), federatedAccountService),
      orgMembershipService,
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
      Object.assign(unused<TGroupManagementService>(), groupManagementService),
      userGroupMemberships,
      membershipService
    )
  };
};

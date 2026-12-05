import slugify from "@sindresorhus/slugify";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus, TGroups } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import {
  TGroupManagementService,
  TGroupMemberService,
  TMembershipService
} from "@app/domains/platform/access-control/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { TUserService } from "@app/domains/platform/user-accounts/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { alphaNumericNanoId } from "@app/lib/nanoid";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { ScimEventType } from "../../models/scim-event";
import { TScimDirectoryStore, TScimGroupMember, TUserFederationEeStores, TUserGroupMemberships } from "../dependencies";
import { scimDetails, scimDisabled, scimOrgNotFound } from "../helpers/scim-errors";
import {
  applyScimPatch,
  buildScimGroup,
  buildScimList,
  parseScimGroupFilter,
  TScimGroup,
  TScimList,
  TScimPatchOperation
} from "../helpers/scim-resources";
import { TScimService } from "../scim/service";

export type TScimGroupMemberRef = { value: string; display?: string };

export type TScimGroupService = {
  // startIndex is 1-based.
  listGroups(input: {
    orgId: string;
    startIndex: number;
    limit: number;
    filter?: string;
    isMembersExcluded?: boolean;
  }): Promise<TScimList<TScimGroup>>;
  // With members excluded, the group has no members key at all.
  getGroup(input: {
    orgId: string;
    groupId: string;
    isMembersExcluded?: boolean;
  }): Promise<TScimGroup | Omit<TScimGroup, "members">>;
  // Members are org membership ids; ones outside the org are left out.
  createGroup(input: { orgId: string; displayName: string; members?: TScimGroupMemberRef[] }): Promise<TScimGroup>;
  replaceGroup(input: {
    orgId: string;
    groupId: string;
    displayName: string;
    members: TScimGroupMemberRef[];
  }): Promise<TScimGroup>;
  patchGroup(input: { orgId: string; groupId: string; operations: TScimPatchOperation[] }): Promise<TScimGroup>;
};

const CREATE_PLAN_REFUSAL =
  "Failed to create a SCIM group due to plan restriction. Upgrade plan to create a SCIM group.";
const UPDATE_PLAN_REFUSAL = "Failed to update SCIM group due to plan restriction. Upgrade plan to update SCIM group.";

const groupNotFound = () => new EntityNotFoundError({ message: "Group Not Found", details: scimDetails() });

const groupNameTaken = (displayName: string, cause: unknown, scimType?: string) =>
  new StateConflictError({
    message: `Group with name '${displayName}' already exists in the organization`,
    details: scimDetails(scimType ? { scimType } : {}),
    cause
  });

const toMemberRefs = (members: TScimGroupMember[]) =>
  members.map((member) => ({
    value: member.orgMembershipId,
    display: `${member.firstName ?? ""} ${member.lastName ?? ""}`
  }));

const PRIMARY = { readFrom: ReadFrom.Primary };

const toScimGroup = (group: TGroups, members: TScimGroupMemberRef[]) =>
  buildScimGroup({
    groupId: group.id,
    name: group.name,
    members,
    createdAt: group.createdAt,
    updatedAt: group.updatedAt
  });

// The SCIM groups an org's identity provider reads and provisions: the org's own groups and who is in them. Writes to
// one group run under its SCIM lock, so concurrent PUTs and PATCHes from the provider apply one after the other.
export class ScimGroupService implements TScimGroupService {
  constructor(
    private readonly scimDirectoryStore: TScimDirectoryStore,
    private readonly transactionRunner: TTransactionRunner<TUserFederationEeStores>,
    private readonly scimService: TScimService,
    private readonly licenseService: TLicenseService,
    private readonly organizationsService: TOrganizationsService,
    private readonly groupManagementService: TGroupManagementService,
    private readonly userGroupMemberships: Pick<TUserGroupMemberships, "within">,
    private readonly membershipService: TMembershipService,
    private readonly groupMemberService: TGroupMemberService,
    private readonly userService: TUserService
  ) {}

  async listGroups({
    orgId,
    startIndex,
    limit,
    filter,
    isMembersExcluded
  }: {
    orgId: string;
    startIndex: number;
    limit: number;
    filter?: string;
    isMembersExcluded?: boolean;
  }): Promise<TScimList<TScimGroup>> {
    await this.findScimOrg(orgId);
    const parsedFilter = parseScimGroupFilter(filter);
    if (!parsedFilter) return buildScimList<TScimGroup>({ resources: [], startIndex, totalResults: 0 });

    const { groups, totalCount: totalResults } = await this.groupManagementService.listOwnGroups({
      ...parsedFilter,
      orgId,
      offset: startIndex - 1,
      limit
    });
    if (isMembersExcluded) {
      return buildScimList({ resources: groups.map((group) => toScimGroup(group, [])), startIndex, totalResults });
    }

    const resources: TScimGroup[] = [];
    for (const group of groups) {
      // One group at a time, so a page doesn't take a pool connection per group.
      // eslint-disable-next-line no-await-in-loop
      const members = await this.scimDirectoryStore.listGroupMembersInOrg(
        { groupId: group.id, orgId },
        { readFrom: ReadFrom.Replica }
      );
      resources.push(toScimGroup(group, toMemberRefs(members)));
    }

    await this.scimService.recordEvent({
      orgId,
      eventType: ScimEventType.LIST_GROUPS,
      event: { numberOfGroups: resources.length, filter: filter?.slice(0, 500) }
    });
    return buildScimList({ resources, startIndex, totalResults });
  }

  async getGroup({
    orgId,
    groupId,
    isMembersExcluded
  }: {
    orgId: string;
    groupId: string;
    isMembersExcluded?: boolean;
  }): Promise<TScimGroup | Omit<TScimGroup, "members">> {
    await this.findScimOrg(orgId);
    const group = isUuidV4(groupId) ? await this.groupManagementService.findOwnGroup({ orgId, groupId }) : null;
    if (!group) throw groupNotFound();

    if (isMembersExcluded) {
      await this.scimService.recordEvent({
        orgId,
        eventType: ScimEventType.GET_GROUP,
        event: { groupName: group.name }
      });
      const { members, ...withoutMembers } = toScimGroup(group, []);
      return withoutMembers;
    }

    const memberships = await this.scimDirectoryStore.listGroupOrgMemberships(
      { orgId, groupId: group.id },
      { readFrom: ReadFrom.Replica }
    );
    await this.scimService.recordEvent({
      orgId,
      eventType: ScimEventType.GET_GROUP,
      event: { groupName: group.name, numberOfMembers: memberships.length }
    });
    return toScimGroup(
      group,
      memberships.map(({ membershipId, firstName, lastName }) => ({
        value: membershipId,
        display: `${firstName} ${lastName}`
      }))
    );
  }

  async createGroup({
    orgId,
    displayName,
    members
  }: {
    orgId: string;
    displayName: string;
    members?: TScimGroupMemberRef[];
  }): Promise<TScimGroup> {
    await this.assertGroupsPlan(orgId, CREATE_PLAN_REFUSAL);
    const rootOrgId = await this.findScimOrg(orgId);

    const { group, addedUserIds } = await this.transactionRunner.run(async ({ stores, tx }) => {
      const groups = this.groupManagementService.within(tx);
      if (await groups.findOwnGroupByName({ orgId, name: displayName })) {
        throw groupNameTaken(displayName, undefined);
      }
      const created = await groups
        .createGroup({
          orgId,
          name: displayName,
          slug: slugify(`${displayName}-${alphaNumericNanoId(4)}`),
          role: { slug: OrgMembershipRole.NoAccess, customRoleId: null }
        })
        .catch((error: unknown) => {
          if (error instanceof RuleViolationError) throw groupNameTaken(displayName, error);
          throw error;
        });
      if (!members?.length) return { group: created, addedUserIds: [] };

      const membershipIds = members.map((member) => member.value);
      const orgMemberships = await this.findUserMemberships(tx, { orgId, membershipIds });
      const added = await this.userGroupMemberships.within(tx).addUsers({
        group: { id: created.id, orgId, rootOrgId, slug: created.slug },
        userIds: orgMemberships.map((membership) => membership.actor.id),
        strict: false
      });
      await this.syncInvitedMemberRoles(stores, tx, { orgId, groupName: created.name, membershipIds });
      return { group: created, addedUserIds: added.map((user) => user.id) };
    });

    const addedMembers = await this.listMemberRefsOfUsers({ orgId, userIds: addedUserIds });
    await this.scimService.recordEvent({
      orgId,
      eventType: ScimEventType.CREATE_GROUP,
      event: { groupName: group.name, numberOfMembers: addedMembers.length }
    });
    return toScimGroup(group, addedMembers);
  }

  async replaceGroup({
    orgId,
    groupId,
    displayName,
    members
  }: {
    orgId: string;
    groupId: string;
    displayName: string;
    members: TScimGroupMemberRef[];
  }): Promise<TScimGroup> {
    await this.assertGroupsPlan(orgId, UPDATE_PLAN_REFUSAL);
    const rootOrgId = await this.findScimOrg(orgId);

    const { group, appliedMembers } = await this.transactionRunner.run(async ({ stores, tx }) => {
      const current = await this.lockAndFindGroup(stores, tx, { orgId, groupId });
      const replaced = await this.applyGroupState(stores, tx, {
        group: current,
        orgId,
        rootOrgId,
        displayName,
        members
      });
      return {
        group: replaced,
        appliedMembers: await stores.scimDirectoryStore.listGroupMembersInOrg({ groupId: replaced.id, orgId })
      };
    });

    await this.scimService.recordEvent({
      orgId,
      eventType: ScimEventType.REPLACE_GROUP,
      event: { groupName: group.name, numberOfMembers: appliedMembers.length }
    });
    // The members applied, not the ones asked for: ids outside the org are dropped, and echoing the request would tell
    // the identity provider they were added.
    return toScimGroup(group, toMemberRefs(appliedMembers));
  }

  async patchGroup({
    orgId,
    groupId,
    operations
  }: {
    orgId: string;
    groupId: string;
    operations: TScimPatchOperation[];
  }): Promise<TScimGroup> {
    await this.assertGroupsPlan(orgId, UPDATE_PLAN_REFUSAL);
    const rootOrgId = await this.findScimOrg(orgId);

    const { scimGroup, appliedMembers } = await this.transactionRunner.run(async ({ stores, tx }) => {
      const current = await this.lockAndFindGroup(stores, tx, { orgId, groupId });
      const currentMembers = await stores.scimDirectoryStore.listGroupMembersInOrg({ groupId: current.id, orgId });
      const patched = applyScimPatch(
        toScimGroup(
          current,
          currentMembers.map((member) => ({ value: member.orgMembershipId }))
        ),
        operations
      );
      await this.applyGroupState(stores, tx, {
        group: current,
        orgId,
        rootOrgId,
        displayName: patched.displayName,
        // Removing the last member, or "members" itself, leaves the patched group without the key.
        members: patched.members ?? []
      });
      return {
        scimGroup: patched,
        appliedMembers: await stores.scimDirectoryStore.listGroupMembersInOrg({ groupId: current.id, orgId })
      };
    });

    await this.scimService.recordEvent({
      orgId,
      eventType: ScimEventType.UPDATE_GROUP,
      event: { groupName: scimGroup.displayName, numberOfMembers: appliedMembers.length }
    });
    return { ...scimGroup, members: toMemberRefs(appliedMembers) };
  }

  // Groups may belong to a sub-org. Returns the org's root, which group membership changes lock on.
  private async findScimOrg(orgId: string): Promise<string> {
    const org = await this.organizationsService.findOrganizationWithAuthMethod(orgId);
    if (!org) throw scimOrgNotFound("Organization Not Found");
    if (!org.scimEnabled) throw scimDisabled();
    return org.rootOrgId ?? org.id;
  }

  private async assertGroupsPlan(orgId: string, refusal: string) {
    const plan = await this.licenseService.getPlan(orgId);
    if (!plan.has(PlanFeature.Groups)) throw new RuleViolationError({ message: refusal });
  }

  // The lock comes first, so the group and its members are read after any concurrent change to them committed.
  private async lockAndFindGroup(
    stores: TUserFederationEeStores,
    tx: TTransaction,
    { orgId, groupId }: { orgId: string; groupId: string }
  ) {
    await stores.scimGroupLocks.lockGroup(groupId);
    const group = isUuidV4(groupId)
      ? await this.groupManagementService.within(tx).findOwnGroup({ orgId, groupId })
      : null;
    if (!group) throw groupNotFound();
    return group;
  }

  // Makes the group's name and members what the identity provider says, reading every member in the transaction so
  // the adds and removes are decided on what is committed. Returns the group as stored.
  private async applyGroupState(
    stores: TUserFederationEeStores,
    tx: TTransaction,
    {
      group,
      orgId,
      rootOrgId,
      displayName,
      members
    }: { group: TGroups; orgId: string; rootOrgId: string; displayName: string; members: TScimGroupMemberRef[] }
  ): Promise<TGroups> {
    const membershipIds = members.map((member) => member.value);
    const orgMemberships = membershipIds.length ? await this.findUserMemberships(tx, { orgId, membershipIds }) : [];
    const wantedUserIds = new Set(orgMemberships.map((membership) => membership.actor.id));
    const currentUserIds = await this.groupMemberService.within(tx).listUserIds(group.id);
    const currentUserIdSet = new Set(currentUserIds);

    const ref = { id: group.id, orgId, rootOrgId, slug: group.slug };
    const groupMemberships = this.userGroupMemberships.within(tx);
    const toAdd = orgMemberships
      .filter((membership) => !currentUserIdSet.has(membership.actor.id))
      .map((membership) => membership.actor.id);
    if (toAdd.length) await groupMemberships.addUsers({ group: ref, userIds: toAdd, strict: false });
    const toRemove = currentUserIds.filter((userId) => !wantedUserIds.has(userId));
    if (toRemove.length) await groupMemberships.removeUsers({ group: ref, userIds: toRemove, strict: false });

    let stored = group;
    if (group.name !== displayName) {
      stored = await this.groupManagementService
        .within(tx)
        .renameGroup({ groupId: group.id, name: displayName })
        .catch((error: unknown) => {
          if (error instanceof RuleViolationError) throw groupNameTaken(displayName, error, "uniqueness");
          throw error;
        });
      await stores.externalGroupRoleMappingStore.renameGroup({ orgId, from: group.name, to: displayName });
    }
    await this.syncInvitedMemberRoles(stores, tx, { orgId, groupName: stored.name, membershipIds });
    return stored;
  }

  // An invited member who joins a group the org maps to a role gets that role instead of the org's default.
  private async syncInvitedMemberRoles(
    stores: TUserFederationEeStores,
    tx: TTransaction,
    { orgId, groupName, membershipIds }: { orgId: string; groupName: string; membershipIds: string[] }
  ) {
    if (!membershipIds.length) return;
    const mappings = await stores.externalGroupRoleMappingStore.findByOrgId(orgId, { readFrom: ReadFrom.Primary });
    const mapping = mappings.roleFor(groupName);
    if (!mapping) return;

    const invited = (await this.findUserMemberships(tx, { orgId, membershipIds })).filter(
      (membership) => membership.status === OrgMembershipStatus.Invited
    );
    const memberships = this.membershipService.within(tx);
    const customRoleIds = new Map(mapping.roleId ? [[mapping.role, mapping.roleId]] : []);
    for (const { id: membershipId } of invited) {
      // eslint-disable-next-line no-await-in-loop
      await memberships.changeMembership({
        membershipId,
        roles: { roles: [{ role: mapping.role, isTemporary: false }], customRoleIds }
      });
    }
  }

  // The org's user memberships among the ids the identity provider sent, read in the transaction. Ids that are not
  // user memberships of the org are left out.
  private findUserMemberships(tx: TTransaction, { orgId, membershipIds }: { orgId: string; membershipIds: string[] }) {
    return this.membershipService
      .within(tx)
      .findMembersByIds({ scope: AccessScope.Organization, orgId }, membershipIds, { actorType: ActorType.USER });
  }

  // The users' own org memberships, named for SCIM, leaving out ghost users. Read from the primary, because the users
  // were added to the group moments ago.
  private async listMemberRefsOfUsers({
    orgId,
    userIds
  }: {
    orgId: string;
    userIds: string[];
  }): Promise<TScimGroupMemberRef[]> {
    const memberships = await this.membershipService.getMembersByActors(
      { scope: AccessScope.Organization, orgId },
      userIds.map((userId) => Actor.user(userId)),
      PRIMARY
    );
    const users = await this.userService.listUsersByIds(
      memberships.map((membership) => membership.actor.id),
      PRIMARY
    );
    const usersById = new Map(users.map((user) => [user.id, user]));
    return memberships.flatMap((membership) => {
      const user = usersById.get(membership.actor.id);
      return user ? [{ value: membership.id, display: `${user.firstName} ${user.lastName}` }] : [];
    });
  }
}

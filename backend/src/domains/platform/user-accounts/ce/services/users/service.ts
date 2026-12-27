import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { Group, TGroupService, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  OrgPermissionMemberActions,
  OrgPermissionSubjects,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { unique } from "@app/lib/fn";

import { User } from "../../models/user";
import { TUserAccount, TUserNameMatch, TUserProfile, TUserStore } from "../dependencies";

export type TOrgUserMemberSearch = { orgId: string; limit: number } & ({ search: string } | { userId: string });

// The account's own profile and changes, and the user lookups other domains make.
export type TUserService = {
  getProfile(userId: string): Promise<TUserProfile>;
  // Null when the user doesn't exist.
  findUser(userId: string, options?: TReadOptions): Promise<User | null>;
  // Missing and ghost users are left out.
  listUsersByIds(userIds: string[], options?: TReadOptions): Promise<User[]>;
  // The org's user members, whose own org row holds a role in any status, active or not, that a search or an id
  // names. A search matches the first name, last name, username and email joined by spaces, as plain text, ignoring
  // case. Ghosts are left out. Up to limit, in no set order. No permission check.
  searchOrgUserMembers(input: TOrgUserMemberSearch): Promise<TUserNameMatch[]>;
  // Case sensitive, as usernames are stored. Null when nobody holds it.
  findUserByUsername(username: string, options?: TReadOptions): Promise<User | null>;
  // The users holding these exact usernames.
  listUsersByUsernames(usernames: string[]): Promise<User[]>;
  markEmailVerified(user: User): Promise<User>;
  rename(input: { userId: string; firstName: string; lastName: string }): Promise<User>;
  changeAuthMethods(input: { userId: string; authMethods: AuthMethod[] }): Promise<User>;
  // Every account sharing the user's email, the user's own marked.
  listAccountsWithEmail(input: { userId: string; email: string }): Promise<(TUserAccount & { isMyAccount: boolean })[]>;
  // The groups the named user belongs to in the actor's org. Anyone can list their own; others need Member read.
  listUserGroups(input: { actor: TActorContext; username: string }): Promise<Group[]>;
};

const userNotFound = (userId: string, name: string) =>
  new EntityNotFoundError({ message: `User with ID '${userId}' not found`, name });

export class UserService implements TUserService {
  constructor(
    private readonly userStore: TUserStore,
    private readonly membershipService: TMembershipService,
    private readonly groupService: TGroupService,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly organizationsService: TOrganizationsService
  ) {}

  async getProfile(userId: string): Promise<TUserProfile> {
    const profile = await this.userStore.findProfile(userId);
    if (!profile) throw userNotFound(userId, "GetMe");
    return { ...profile, encryptionVersion: 2 };
  }

  findUser(userId: string, options?: TReadOptions): Promise<User | null> {
    return this.userStore.findById(userId, options);
  }

  listUsersByIds(userIds: string[], options?: TReadOptions): Promise<User[]> {
    return this.userStore.listByIds(userIds, options);
  }

  async searchOrgUserMembers(input: TOrgUserMemberSearch): Promise<TUserNameMatch[]> {
    const memberIds = await this.membershipService.listUserMemberIdsHoldingRole({ orgId: input.orgId });
    if ("userId" in input) {
      // Postgres returns uuids in lowercase, and a uuid the caller passes may be in either case.
      const userId = input.userId.toLowerCase();
      if (!memberIds.includes(userId)) return [];
      return this.userStore.searchByIds({ userIds: [userId], limit: input.limit });
    }
    return this.userStore.searchByIds({ userIds: memberIds, search: input.search, limit: input.limit });
  }

  findUserByUsername(username: string, options?: TReadOptions): Promise<User | null> {
    return this.userStore.findByUsername(username, options);
  }

  listUsersByUsernames(usernames: string[]): Promise<User[]> {
    return this.userStore.listByUsernames(usernames);
  }

  markEmailVerified(user: User): Promise<User> {
    user.markEmailVerified();
    return this.userStore.saveEmailVerified(user);
  }

  async rename({ userId, firstName, lastName }: { userId: string; firstName: string; lastName: string }) {
    const user = await this.userStore.findById(userId, { readFrom: ReadFrom.Primary });
    if (!user) throw userNotFound(userId, "UpdateUserName");
    user.rename({ firstName, lastName });
    return this.userStore.saveName(user);
  }

  async changeAuthMethods({ userId, authMethods }: { userId: string; authMethods: AuthMethod[] }) {
    const user = await this.userStore.findById(userId, { readFrom: ReadFrom.Primary });
    if (!user) throw userNotFound(userId, "UpdateAuthMethods");
    user.changeAuthMethods(authMethods);
    return this.userStore.saveAuthMethods(user);
  }

  async listAccountsWithEmail({ userId, email }: { userId: string; email: string }) {
    const users = await this.userStore.listByEmail(email, { readFrom: ReadFrom.Primary });
    const memberships = await Promise.all(
      users.map((user) => this.membershipService.listUserOrgMemberships(user.id, { readFrom: ReadFrom.Primary }))
    );
    const orgs = await this.organizationsService.listOrganizations(
      memberships.flat().map(({ orgId }) => orgId),
      { readFrom: ReadFrom.Primary }
    );
    const orgsById = new Map(orgs.map((org) => [org.id, org]));
    return users.map((user, index) => {
      const account = user.toJSON();
      const organizations = unique(
        memberships[index].flatMap(({ orgId }) => {
          const org = orgsById.get(orgId);
          return org ? [{ name: org.name, slug: org.slug }] : [];
        }),
        ({ slug }) => slug
      );
      return { ...account, organizations, isMyAccount: account.id === userId };
    });
  }

  async listUserGroups({ actor, username }: { actor: TActorContext; username: string }): Promise<Group[]> {
    const user = await this.userStore.findByUsername(username);
    if (!user) {
      throw new EntityNotFoundError({
        message: "The requested entity is not found",
        name: `User with username '${username}' not found`
      });
    }
    if (user.id !== actor.principal.id) {
      const permission = await this.orgPermissionService.getOrgPermission({ actor });
      permission.assert({ action: OrgPermissionMemberActions.Read, subject: OrgPermissionSubjects.Member });
    }
    return this.groupService.findUserGroupsInOrg({ orgId: actor.org.id, userId: user.id });
  }
}

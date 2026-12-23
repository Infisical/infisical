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
import { TUserAccount, TUserProfile, TUserStore } from "../dependencies";

// The account's own profile and changes, and the user lookups other domains make.
export type TUserService = {
  getProfile(userId: string): Promise<TUserProfile>;
  // Null when the user doesn't exist.
  findUser(userId: string, options?: TReadOptions): Promise<User | null>;
  // Missing and ghost users are left out.
  listUsersByIds(userIds: string[], options?: TReadOptions): Promise<User[]>;
  // Which of these users are ghosts, the accounts that hold project key material and belong to nobody.
  findGhostUserIds(userIds: string[], options?: TReadOptions): Promise<string[]>;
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

  findGhostUserIds(userIds: string[], options?: TReadOptions): Promise<string[]> {
    return this.userStore.findGhostIds(userIds, options);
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

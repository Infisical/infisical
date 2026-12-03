import { TUserActions } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TGroup, TGroupService, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  OrgPermissionMemberActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { AuthMethod } from "@app/lib/auth/actor-types";

import { User } from "../../models/user";
import { TUserAccount, TUserActionStore, TUserActionStores, TUserProfile, TUserStore } from "../dependencies";

export type TUserService = {
  getProfile(userId: string): Promise<TUserProfile>;
  // Null when the user doesn't exist.
  findUser(userId: string): Promise<User | null>;
  rename(input: { userId: string; firstName: string; lastName: string }): Promise<User>;
  changeAuthMethods(input: { userId: string; authMethods: AuthMethod[] }): Promise<User>;
  // Every account sharing the user's email, the user's own marked.
  listAccountsWithEmail(input: { userId: string; email: string }): Promise<(TUserAccount & { isMyAccount: boolean })[]>;
  // Idempotent: recording an action twice returns the first record.
  recordAction(input: { userId: string; action: string }): Promise<TUserActions>;
  findAction(input: { userId: string; action: string }): Promise<TUserActions | null>;
  getProjectFavorites(input: { userId: string; orgId: string }): Promise<{ projectFavorites: string[] }>;
  setProjectFavorites(input: { userId: string; orgId: string; projectIds: string[] }): Promise<string[]>;
  // The groups the named user belongs to in the actor's org. Anyone can list their own; others need Member read.
  listUserGroups(input: { actor: TActorContext; username: string }): Promise<TGroup[]>;
};

const userNotFound = (userId: string, name: string) =>
  new EntityNotFoundError({ message: `User with ID '${userId}' not found`, name });

export class UserService implements TUserService {
  constructor(
    private readonly userStore: TUserStore,
    private readonly userActionStore: TUserActionStore,
    private readonly userActionTransactionRunner: TTransactionRunner<TUserActionStores>,
    private readonly membershipService: TMembershipService,
    private readonly groupService: TGroupService,
    private readonly orgPermissionService: TOrgPermissionService
  ) {}

  async getProfile(userId: string): Promise<TUserProfile> {
    const profile = await this.userStore.findProfile(userId);
    if (!profile) throw userNotFound(userId, "GetMe");
    return { ...profile, encryptionVersion: 2 };
  }

  findUser(userId: string): Promise<User | null> {
    return this.userStore.findById(userId);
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
    const accounts = await this.userStore.listAccountsByEmail(email, { readFrom: ReadFrom.Primary });
    return accounts.map((account) => ({ ...account, isMyAccount: account.id === userId }));
  }

  recordAction({ userId, action }: { userId: string; action: string }): Promise<TUserActions> {
    return this.userActionTransactionRunner.run(async ({ stores }) => {
      const existing = await stores.userActionStore.find({ userId, action }, { readFrom: ReadFrom.Primary });
      return existing ?? stores.userActionStore.insert({ userId, action });
    });
  }

  findAction({ userId, action }: { userId: string; action: string }): Promise<TUserActions | null> {
    return this.userActionStore.find({ userId, action });
  }

  async getProjectFavorites({ userId, orgId }: { userId: string; orgId: string }) {
    return { projectFavorites: await this.membershipService.getProjectFavorites({ userId, orgId }) };
  }

  setProjectFavorites({ userId, orgId, projectIds }: { userId: string; orgId: string; projectIds: string[] }) {
    return this.membershipService.setProjectFavorites({ userId, orgId, projectIds });
  }

  async listUserGroups({ actor, username }: { actor: TActorContext; username: string }): Promise<TGroup[]> {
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

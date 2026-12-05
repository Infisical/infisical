import { OrganizationActionScope, OrgMembershipRole, OrgMembershipStatus, TUserActions } from "@app/db/schemas";
import { TActorContext, TActorContextBase } from "@app/domains/lib/actor-context";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TGroup, TGroupService, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import {
  OrgPermissionMemberActions,
  OrgPermissionSubjects,
  TActorContextService,
  TOrganizationsService,
  TOrgPermissionService,
  TSsoSessionService
} from "@app/domains/platform/organizations/ce/module";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { unique } from "@app/lib/fn";

import { AccountDeletion, TAccountDeletionRecord, TDeletionOrg } from "../../models/account-deletion";
import { ServerAdmins } from "../../models/server-admins";
import { User } from "../../models/user";
import {
  TUserAccount,
  TUserActionStore,
  TUserActionStores,
  TUserProfile,
  TUserStore,
  TUserStores
} from "../dependencies";
import { TUserTransaction, UserTransaction } from "./user-transaction";

const PRIMARY = { readFrom: ReadFrom.Primary };
const SIGN_IN_USER_PAGE_SIZE = 100;

export type TUserService = {
  getProfile(userId: string): Promise<TUserProfile>;
  // Null when the user doesn't exist.
  findUser(userId: string, options?: TReadOptions): Promise<User | null>;
  // Missing and ghost users are left out.
  listUsersByIds(userIds: string[], options?: TReadOptions): Promise<User[]>;
  // Case sensitive, as usernames are stored. Null when nobody holds it.
  findUserByUsername(username: string, options?: TReadOptions): Promise<User | null>;
  // The users holding these exact usernames.
  listUsersByUsernames(usernames: string[]): Promise<User[]>;
  // Saves the user's email as verified.
  markEmailVerified(user: User): Promise<User>;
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
  // What deleting the user's own account would take with it, and what stops it.
  getEligibility(userId: string): Promise<TAccountDeletionRecord>;
  // Refuses the deletion of the actor's own account (see AccountDeletion.assertDeletable), then any org it would take
  // with it that the current login can't act in (not a member, or its SSO policy). Returns those orgs, which the
  // caller deletes before the account.
  authorizeSelfDeletion(input: { actor: TActorContext; lastMemberOrganizationIds?: string[] }): Promise<TDeletionOrg[]>;
  // The server admin console's deletes: one user, or several at once. Refuses to leave the instance without a server
  // admin.
  authorizeAdminDeletion(input: { userId: string } | { userIds: string[] }): Promise<void>;
  // For the deletion orchestrators, which keep the transaction for the cleanup other modules still own.
  within(tx: TTransaction): TUserTransaction;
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
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly organizationsService: TOrganizationsService,
    private readonly actorContextService: TActorContextService<TActorContextBase>,
    private readonly ssoSessionService: TSsoSessionService,
    private readonly transactionRunner: TTransactionRunner<TUserStores>,
    private readonly eventEmitterService: TEventEmitterService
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
    const primary = { readFrom: ReadFrom.Primary };
    const users = await this.userStore.listByEmail(email, primary);
    const memberships = await Promise.all(
      users.map((user) => this.membershipService.listUserOrgMemberships(user.id, primary))
    );
    const orgs = await this.organizationsService.listOrganizations(
      memberships.flat().map(({ orgId }) => orgId),
      primary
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

  async getEligibility(userId: string): Promise<TAccountDeletionRecord> {
    return (await this.assessDeletion(userId)).toJSON();
  }

  async authorizeSelfDeletion({
    actor,
    lastMemberOrganizationIds
  }: {
    actor: TActorContext;
    lastMemberOrganizationIds?: string[];
  }): Promise<TDeletionOrg[]> {
    const deletion = await this.assessDeletion(actor.principal.id);
    const lastMemberOrgs = deletion.assertDeletable(lastMemberOrganizationIds);

    for (const org of lastMemberOrgs) {
      // eslint-disable-next-line no-await-in-loop
      const refusal = await this.findLoginRefusal(actor, org.id);
      if (refusal) throw AccountDeletion.loginCannotDeleteOrg(org, refusal);
    }
    return lastMemberOrgs;
  }

  async authorizeAdminDeletion(input: { userId: string } | { userIds: string[] }): Promise<void> {
    const serverAdmins = ServerAdmins.of(await this.userStore.listServerAdminIds({ readFrom: ReadFrom.Primary }));
    if ("userId" in input) serverAdmins.assertCanDeleteUser(input.userId);
    else serverAdmins.assertCanDeleteUsers(input.userIds);
  }

  within(tx: TTransaction): TUserTransaction {
    return new UserTransaction(this.transactionRunner.within(tx), this.eventEmitterService.within(tx));
  }

  // Why the actor's login could not act in the org: not a member, or the org's SSO policy. Null when it can.
  private async findLoginRefusal(actor: TActorContext, orgId: string): Promise<string | null> {
    try {
      const orgActor = await this.actorContextService.forPrincipal({ principal: actor.principal, orgId });
      await this.orgPermissionService.getOrgPermission({
        actor: orgActor,
        scope: OrganizationActionScope.Any
      });
      const ssoRefusal = await this.ssoSessionService.findSsoSessionRefusal(orgActor);
      return ssoRefusal?.message ?? null;
    } catch (error) {
      if (error instanceof PermissionDeniedError) return error.message;
      throw error;
    }
  }

  // Everything here reads the primary: the org lists pick orgs to delete, and replica lag could hide someone who just
  // joined or a server admin who was just granted or revoked.
  private async assessDeletion(userId: string): Promise<AccountDeletion> {
    const serverAdmins = ServerAdmins.of(await this.userStore.listServerAdminIds(PRIMARY));
    const lastMemberOrgs = await this.listOrgsWhereLastMember(userId);
    const lastAdminOrgIds = await this.membershipService.listOrgsWhereUserIsLastRoleHolder(
      { userId, role: OrgMembershipRole.Admin },
      PRIMARY
    );
    const lastAdminOrgs = await this.organizationsService.listOrgNames(lastAdminOrgIds, PRIMARY);
    return AccountDeletion.assess({ isOnlyServerAdmin: serverAdmins.isOnly(userId), lastMemberOrgs, lastAdminOrgs });
  }

  // Root orgs the user can sign in to (an active membership that is not invited) where no other non-ghost user can,
  // directly or through a group, in the org or any org under it.
  private async listOrgsWhereLastMember(userId: string): Promise<{ id: string; name: string }[]> {
    const signInOrgIds = (await this.membershipService.listUserOrgMemberships(userId, PRIMARY))
      .filter((membership) => membership.isActive && membership.status !== OrgMembershipStatus.Invited)
      .map((membership) => membership.orgId);
    if (!signInOrgIds.length) return [];
    const trees = await this.organizationsService.listRootOrgTrees(signInOrgIds, PRIMARY);
    const lastMemberOrgs: { id: string; name: string }[] = [];
    for (const tree of trees) {
      // eslint-disable-next-line no-await-in-loop
      if (!(await this.hasOtherSignInUser(tree.orgIds, userId))) lastMemberOrgs.push({ id: tree.id, name: tree.name });
    }
    return lastMemberOrgs;
  }

  // Ghosts are few, so this stops within a page or two however many members the orgs have.
  private async hasOtherSignInUser(orgIds: string[], userId: string): Promise<boolean> {
    let afterUserId: string | undefined;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const userIds = await this.membershipService.pageSignInUserIds(
        { orgIds, excludeUserId: userId, afterUserId, limit: SIGN_IN_USER_PAGE_SIZE },
        PRIMARY
      );
      if (!userIds.length) return false;
      // eslint-disable-next-line no-await-in-loop
      if ((await this.userStore.listByIds(userIds, PRIMARY)).length) return true;
      if (userIds.length < SIGN_IN_USER_PAGE_SIZE) return false;
      afterUserId = userIds[userIds.length - 1];
    }
  }
}
